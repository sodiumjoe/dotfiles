import { createHash } from "node:crypto"
import { join } from "node:path"
import { createJsonFiles, type JsonFiles } from "./files.js"
import { REPLY_BACKLOG, RETAIN_MS, keyString, parseFrom, parseItem, type FromLabel, type ItemKey, type MessageItem, messageSubmissionId } from "./model.js"

export type InboxEntry = { item: MessageItem; from: FromLabel; arrived: number; at: string; state: "waiting" | "submitting"; submissionId: string; generation: string | null }
export type Queues = {
  outbox: { add(item: Omit<MessageItem, "seq" | "createdAt">): Promise<MessageItem>; list(): Promise<MessageItem[]>; remove(keys: ItemKey[]): Promise<void> }
  inbox: {
    add(agentId: string, item: MessageItem, from: FromLabel): Promise<InboxEntry>
    list(agentId: string): Promise<InboxEntry[]>
    agents(): Promise<string[]>
    update(agentId: string, key: ItemKey, change: (entry: InboxEntry) => void): Promise<InboxEntry | null>
    remove(agentId: string, keys: ItemKey[]): Promise<void>
    dropMessage(messageId: string, agentId: string): Promise<InboxEntry[]>
    dropAgent(agentId: string): Promise<InboxEntry[]>
    requests(agentId: string): Promise<number>
  }
  seen: { has(sourceHostId: string, key: ItemKey): Promise<boolean>; add(sourceHostId: string, key: ItemKey): Promise<void>; forget(sourceHostId: string, keys: ItemKey[]): Promise<void>; drop(sourceHostId: string): Promise<void>; prune(): Promise<void> }
  empty(): Promise<boolean>
  flushed(): Promise<void>
}

type InboxFile = { version: 1; agentId: string; entries: InboxEntry[] }
type SeenFile = { version: 1; keys: Record<string, string> }

const ORDER = "order"
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const outboxName = (key: ItemKey): string => createHash("sha256").update(keyString(key)).digest("hex").slice(0, 32)
const sameKey = (a: ItemKey, b: ItemKey): boolean => keyString(a) === keyString(b)
const isBacklogReply = (item: MessageItem): boolean => item.key.kind === "reply" && !item.final

function parseEntry(raw: unknown): InboxEntry | null {
  try {
    if (!object(raw) || (raw.state !== "waiting" && raw.state !== "submitting")) return null
    if (typeof raw.arrived !== "number" || !Number.isSafeInteger(raw.arrived) || typeof raw.at !== "string" || typeof raw.submissionId !== "string") return null
    if (raw.generation !== null && typeof raw.generation !== "string") return null
    return { item: parseItem(raw.item), from: parseFrom(raw.from), arrived: raw.arrived, at: raw.at, state: raw.state, submissionId: raw.submissionId, generation: raw.generation }
  } catch { return null }
}

function backlog<T>(held: T[], item: (value: T) => MessageItem, incoming: MessageItem): { removed: T[]; dropped: number } {
  if (!isBacklogReply(incoming)) return { removed: [], dropped: incoming.dropped }
  const same = held.filter(value => { const other = item(value); return isBacklogReply(other) && other.key.messageId === incoming.key.messageId })
    .sort((a, b) => item(a).seq - item(b).seq)
  const excess = same.length + 1 - REPLY_BACKLOG
  if (excess <= 0) return { removed: [], dropped: incoming.dropped }
  const removed = same.slice(0, excess)
  const carried = Math.max(incoming.dropped, ...same.map(value => item(value).dropped))
  return { removed, dropped: carried + removed.length }
}

export function createQueues(root: string, now: () => number = Date.now): Queues {
  const base = join(root, "messages")
  const outboxFiles = createJsonFiles(join(base, "outbox")), inboxFiles = createJsonFiles(join(base, "inbox")), seenFiles = createJsonFiles(join(base, "seen"))
  const stamp = (): string => new Date(now()).toISOString()

  const readOutbox = async (): Promise<MessageItem[]> => {
    const found: MessageItem[] = []
    for (const name of await outboxFiles.names()) {
      try { found.push(parseItem(await outboxFiles.read<unknown>(name))) } catch { continue }
    }
    return found.sort((a, b) => a.seq - b.seq)
  }

  const readInbox = async (agentId: string): Promise<InboxEntry[]> => {
    const value = await inboxFiles.read<unknown>(agentId)
    if (!object(value) || value.version !== 1 || value.agentId !== agentId || !Array.isArray(value.entries)) return []
    return value.entries.map(parseEntry).filter((entry): entry is InboxEntry => entry !== null).sort((a, b) => a.arrived - b.arrived)
  }
  const writeInbox = async (agentId: string, entries: InboxEntry[]): Promise<void> => {
    if (entries.length === 0) await inboxFiles.remove(agentId)
    else await inboxFiles.write(agentId, { version: 1, agentId, entries } satisfies InboxFile)
  }
  const inboxAgents = async (): Promise<string[]> => {
    const agents: string[] = []
    for (const name of await inboxFiles.names()) if ((await readInbox(name)).length > 0) agents.push(name)
    return agents
  }

  const readSeen = async (hostId: string): Promise<Record<string, string>> => {
    const value = await seenFiles.read<unknown>(hostId)
    const keys: Record<string, string> = {}
    if (object(value) && value.version === 1 && object(value.keys)) for (const [key, at] of Object.entries(value.keys)) if (typeof at === "string") keys[key] = at
    return keys
  }
  const writeSeen = (hostId: string, keys: Record<string, string>): Promise<void> =>
    Object.keys(keys).length === 0 ? seenFiles.remove(hostId) : seenFiles.write(hostId, { version: 1, keys } satisfies SeenFile)

  const removeFromInbox = (agentId: string, matches: (entry: InboxEntry) => boolean): Promise<InboxEntry[]> => inboxFiles.queued(ORDER, async () => {
    const entries = await readInbox(agentId)
    const removed = entries.filter(matches)
    if (removed.length > 0) await writeInbox(agentId, entries.filter(entry => !matches(entry)))
    return removed
  })

  return {
    outbox: {
      add: item => outboxFiles.queued(ORDER, async () => {
        const held = await readOutbox()
        const existing = held.find(other => sameKey(other.key, item.key))
        if (existing) return existing
        const probe = { ...item, seq: 0, createdAt: "" }
        const { removed, dropped } = backlog(held, value => value, probe)
        for (const gone of removed) await outboxFiles.remove(outboxName(gone.key))
        const stored: MessageItem = { ...item, dropped, seq: held.reduce((highest, other) => Math.max(highest, other.seq), 0) + 1, createdAt: stamp() }
        await outboxFiles.write(outboxName(stored.key), stored)
        return stored
      }),
      list: () => outboxFiles.queued(ORDER, readOutbox),
      remove: keys => outboxFiles.queued(ORDER, async () => { for (const key of keys) await outboxFiles.remove(outboxName(key)) }),
    },
    inbox: {
      add: (agentId, item, from) => inboxFiles.queued(ORDER, async () => {
        const entries = await readInbox(agentId)
        const existing = entries.find(entry => sameKey(entry.item.key, item.key))
        if (existing) return existing
        let arrived = 0
        for (const id of await inboxAgents()) for (const entry of id === agentId ? entries : await readInbox(id)) arrived = Math.max(arrived, entry.arrived)
        const { removed, dropped } = backlog(entries.filter(entry => entry.state === "waiting"), entry => entry.item, item)
        const gone = new Set(removed)
        const entry: InboxEntry = { item: { ...item, dropped }, from, arrived: arrived + 1, at: stamp(), state: "waiting", submissionId: messageSubmissionId(item.key), generation: null }
        await writeInbox(agentId, [...entries.filter(other => !gone.has(other)), entry])
        return entry
      }),
      list: agentId => inboxFiles.queued(ORDER, () => readInbox(agentId)),
      agents: () => inboxFiles.queued(ORDER, inboxAgents),
      update: (agentId, key, change) => inboxFiles.queued(ORDER, async () => {
        const entries = await readInbox(agentId)
        const entry = entries.find(other => sameKey(other.item.key, key))
        if (!entry) return null
        change(entry)
        await writeInbox(agentId, entries)
        return entry
      }),
      remove: async (agentId, keys) => { await removeFromInbox(agentId, entry => keys.some(key => sameKey(entry.item.key, key))) },
      dropMessage: (messageId, agentId) => removeFromInbox(agentId, entry => entry.state === "waiting" && entry.item.key.messageId === messageId),
      dropAgent: agentId => removeFromInbox(agentId, () => true),
      requests: async agentId => (await inboxFiles.queued(ORDER, () => readInbox(agentId))).filter(entry => entry.item.key.kind === "request").length,
    },
    seen: {
      has: (sourceHostId, key) => seenFiles.queued(sourceHostId, async () => Object.hasOwn(await readSeen(sourceHostId), keyString(key))),
      add: (sourceHostId, key) => seenFiles.queued(sourceHostId, async () => {
        const keys = await readSeen(sourceHostId), name = keyString(key)
        if (Object.hasOwn(keys, name)) return
        keys[name] = stamp()
        await writeSeen(sourceHostId, keys)
      }),
      forget: (sourceHostId, keys) => seenFiles.queued(sourceHostId, async () => {
        const held = await readSeen(sourceHostId)
        let changed = false
        for (const key of keys) if (Object.hasOwn(held, keyString(key))) { delete held[keyString(key)]; changed = true }
        if (changed) await writeSeen(sourceHostId, held)
      }),
      drop: sourceHostId => seenFiles.queued(sourceHostId, () => seenFiles.remove(sourceHostId)),
      prune: async () => {
        const time = now()
        for (const hostId of await seenFiles.names()) {
          await seenFiles.queued(hostId, async () => {
            const held = await readSeen(hostId)
            let changed = false
            for (const [name, at] of Object.entries(held)) {
              const parsed = Date.parse(at)
              if (Number.isNaN(parsed) || time - parsed > RETAIN_MS) { delete held[name]; changed = true }
            }
            if (changed) await writeSeen(hostId, held)
          })
        }
      },
    },
    empty: async () => (await outboxFiles.queued(ORDER, readOutbox)).length === 0 && (await inboxFiles.queued(ORDER, inboxAgents)).length === 0,
    flushed: () => Promise.all([outboxFiles.flushed(), inboxFiles.flushed(), seenFiles.flushed()]).then(() => undefined),
  }
}