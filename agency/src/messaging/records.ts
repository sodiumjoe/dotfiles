import { join } from "node:path"
import { parseAddress, type AgentAddress } from "../names/hub.js"
import { createJsonFiles, type JsonFiles } from "./files.js"
import { RETAIN_MS, parseFrom, type FromLabel, type Party } from "./model.js"

export type SentRecord = { version: 1; messageId: string; senderAgentId: string; to: AgentAddress; hop: number; state: "sending" | "accepted" | "closed"; outcome: "replied" | "failed" | "expired" | "closed" | null; replies: number; notices: number; approvalAt: string | null; createdAt: string; activityAt: string }
export type ClosedReason = "replied" | "closed" | "expired" | "gone" | "removed" | "failed" | "interrupted"
export type ReceivedRecord = { version: 1; messageId: string; receiverAgentId: string; sender: Party; from: FromLabel; hop: number; state: "delivering" | "working" | "awaiting" | "open" | "closed"; handling: string | null; repliedInTurn: boolean; replies: number; attributed: string[]; notices: number; createdAt: string; activityAt: string; closedReason: ClosedReason | null }
export type HostState = { version: 1; hubHostId: string | null; pool: boolean | null; removed: Record<string, string>; at: string | null }
export type RecordSet<T> = { get(messageId: string): Promise<T | null>; list(): Promise<T[]>; put(value: T): Promise<void>; update(messageId: string, change: (value: T) => void): Promise<T | null>; remove(messageId: string): Promise<void> }
export type Records = {
  sent: RecordSet<SentRecord>
  received: RecordSet<ReceivedRecord>
  tombstones: { has(side: "sent" | "received", messageId: string): Promise<boolean>; add(side: "sent" | "received", messageId: string): Promise<void> }
  host(): Promise<HostState>
  setHost(change: (value: HostState) => void): Promise<HostState>
  forgotten(): Promise<string[]>
  clearForgotten(agentIds: string[]): Promise<void>
  prune(): Promise<void>
  flushed(): Promise<void>
}

type Tombstones = { version: 1; sent: Record<string, string>; received: Record<string, string> }
type Side = "sent" | "received"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HOST_ID = /^[0-9a-f]{64}$/
const SENT_STATES = ["sending", "accepted", "closed"]
const OUTCOMES = ["replied", "failed", "expired", "closed"]
const RECEIVED_STATES = ["delivering", "working", "awaiting", "open", "closed"]
const REASONS = ["replied", "closed", "expired", "gone", "removed", "failed", "interrupted"]

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const count = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const text = (value: unknown): value is string => typeof value === "string"
const uuid = (value: unknown): boolean => text(value) && UUID.test(value)
const member = (list: string[], value: unknown): boolean => text(value) && list.includes(value)
const attempt = (check: () => unknown): boolean => { try { check(); return true } catch { return false } }

function isSent(value: unknown): value is SentRecord {
  return object(value) && value.version === 1 && uuid(value.messageId) && uuid(value.senderAgentId) && attempt(() => parseAddress(value.to)) && count(value.hop) &&
    member(SENT_STATES, value.state) && (value.outcome === null || member(OUTCOMES, value.outcome)) && count(value.replies) && count(value.notices) &&
    (value.approvalAt === null || text(value.approvalAt)) && text(value.createdAt) && text(value.activityAt)
}

function isReceived(value: unknown): value is ReceivedRecord {
  if (!object(value) || value.version !== 1 || !uuid(value.messageId) || !uuid(value.receiverAgentId)) return false
  const sender = value.sender
  if (!object(sender) || !text(sender.hostId) || !HOST_ID.test(sender.hostId) || !uuid(sender.agentId)) return false
  return attempt(() => parseFrom(value.from)) && count(value.hop) && member(RECEIVED_STATES, value.state) && (value.handling === null || text(value.handling)) &&
    typeof value.repliedInTurn === "boolean" && count(value.replies) && Array.isArray(value.attributed) && value.attributed.every(text) && count(value.notices) &&
    text(value.createdAt) && text(value.activityAt) && (value.closedReason === null || member(REASONS, value.closedReason))
}

function recordSet<T extends { messageId: string }>(files: JsonFiles, valid: (value: unknown) => value is T): RecordSet<T> {
  async function get(messageId: string): Promise<T | null> {
    const value = await files.read<unknown>(messageId)
    return valid(value) ? value : null
  }
  return {
    get,
    list: async () => {
      const found: T[] = []
      for (const name of await files.names()) {
        const value = await get(name)
        if (value !== null) found.push(value)
      }
      return found
    },
    put: value => files.queued(value.messageId, () => files.write(value.messageId, value)),
    update: (messageId, change) => files.queued(messageId, async () => {
      const value = await get(messageId)
      if (value === null) return null
      change(value)
      await files.write(messageId, value)
      return value
    }),
    remove: messageId => files.queued(messageId, () => files.remove(messageId)),
  }
}

const emptyHost = (): HostState => ({ version: 1, hubHostId: null, pool: null, removed: {}, at: null })
const stamps = (value: unknown): Record<string, string> => {
  const result: Record<string, string> = {}
  if (object(value)) for (const [key, stamp] of Object.entries(value)) if (text(stamp)) result[key] = stamp
  return result
}
const expired = (stamp: string, now: number): boolean => { const time = Date.parse(stamp); return Number.isNaN(time) || now - time > RETAIN_MS }

function readForgotten(value: unknown): string[] {
  return object(value) && Array.isArray(value.agents) ? value.agents.filter((agent): agent is string => uuid(agent)) : []
}

export function createRecords(root: string, now: () => number = Date.now): Records {
  const base = join(root, "messages")
  const sent = createJsonFiles(join(base, "sent")), received = createJsonFiles(join(base, "received")), shared = createJsonFiles(base)
  const sentSet = recordSet(sent, isSent), receivedSet = recordSet(received, isReceived)
  const readTombstones = async (): Promise<Tombstones> => {
    const value = await shared.read<unknown>("tombstones")
    const body = object(value) ? value : {}
    return { version: 1, sent: stamps(body.sent), received: stamps(body.received) }
  }
  const readHost = async (): Promise<HostState> => {
    const value = await shared.read<unknown>("host")
    if (!object(value) || value.version !== 1) return emptyHost()
    return { version: 1, hubHostId: text(value.hubHostId) ? value.hubHostId : null, pool: typeof value.pool === "boolean" ? value.pool : null, removed: stamps(value.removed), at: text(value.at) ? value.at : null }
  }
  return {
    sent: sentSet,
    received: receivedSet,
    tombstones: {
      has: async (side: Side, messageId) => Object.hasOwn((await readTombstones())[side], messageId),
      add: (side: Side, messageId) => shared.queued("tombstones", async () => {
        const value = await readTombstones()
        value[side][messageId] = new Date(now()).toISOString()
        await shared.write("tombstones", value)
      }),
    },
    host: readHost,
    setHost: change => shared.queued("host", async () => {
      const value = await readHost()
      change(value)
      await shared.write("host", value)
      return value
    }),
    forgotten: async () => readForgotten(await shared.read<unknown>("forgotten")),
    clearForgotten: agentIds => shared.queued("forgotten", async () => {
      const remaining = readForgotten(await shared.read<unknown>("forgotten")).filter(agent => !agentIds.includes(agent))
      await shared.write("forgotten", { version: 1, agents: remaining })
    }),
    prune: async () => {
      const time = now()
      await shared.queued("tombstones", async () => {
        const value = await readTombstones()
        let changed = false
        for (const side of ["sent", "received"] as const) {
          for (const [id, stamp] of Object.entries(value[side])) if (expired(stamp, time)) { delete value[side][id]; changed = true }
        }
        if (changed) await shared.write("tombstones", value)
      })
      await shared.queued("host", async () => {
        const value = await readHost()
        let changed = false
        for (const [id, stamp] of Object.entries(value.removed)) if (expired(stamp, time)) { delete value.removed[id]; changed = true }
        if (changed) await shared.write("host", value)
      })
      for (const record of await receivedSet.list()) {
        if (record.state === "closed" && expired(record.activityAt, time)) await receivedSet.remove(record.messageId)
      }
    },
    flushed: () => Promise.all([sent.flushed(), received.flushed(), shared.flushed()]).then(() => undefined),
  }
}

export async function markForgotten(root: string, agentId: string): Promise<void> {
  const shared = createJsonFiles(join(root, "messages"))
  await shared.queued("forgotten", async () => {
    const agents = readForgotten(await shared.read<unknown>("forgotten"))
    if (!agents.includes(agentId)) agents.push(agentId)
    await shared.write("forgotten", { version: 1, agents })
  })
}