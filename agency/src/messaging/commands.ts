import { randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"
import type { OutboxStore } from "../delegation/outbox.js"
import type { LiveCore } from "../live/core.js"
import { RequestError } from "../live/errors.js"
import type { AgentAddress } from "../names/hub.js"
import type { Exchange, StoreResult } from "./exchange.js"
import { CHILDREN_REFUSED, EMPTY_TEXT, ENCODED_TOO_LARGE, HOP_LIMIT, HOP_LIMIT_REACHED, ITEM_BYTES, MESSAGE_TEXT_BYTES, ONLY_SENDER_CLOSES, OUTSIDE_AGENT, SELF_MESSAGE, SEND_DEADLINE_MS, SENDER_CLOSED, TEXT_TOO_LARGE, alreadyClosed, ambiguousRef, cutReply, encodedBytes, newNonce, notReceived, notSent, senderGone, unknownAgent, unreachable, type MessageItem } from "./model.js"
import type { Queues } from "./queues.js"
import type { ReceivedRecord, Records, SentRecord } from "./records.js"

export type SendResult = { state: "accepted" | "pending"; messageId: string; to: AgentAddress }
export type MessageRow = { messageId: string; direction: "sent" | "received"; other: AgentAddress; state: "delivering" | "working" | "waiting for approval" | "replied" | "closed" | "failed"; replies: number; createdAt: string; activityAt: string }
export type MessageCommands = {
  send(callerAgentId: string, target: string, text: string): Promise<SendResult>
  reply(callerAgentId: string, messageRef: string, text: string, final: boolean): Promise<{ state: "replied"; messageId: string; reply: number; final: boolean }>
  list(callerAgentId: string): Promise<{ state: "messages"; messages: MessageRow[] }>
  close(callerAgentId: string, messageRef: string): Promise<{ state: "closed"; messageId: string }>
}
export type MessageCommandsInput = {
  hostId: string
  core: LiveCore
  records: Records
  queues: Queues
  exchange: Exchange
  outboxes: OutboxStore
  resolve(target: string, scope: "local" | "any"): Promise<AgentAddress>
  ready?(): Promise<void>
  hopOf(agentId: string): Promise<number>
  attempt(item: MessageItem, to: AgentAddress): Promise<StoreResult | "pending">
  waiting?(messageId: string): Promise<boolean>
  deadlineMs?: number
  now?(): number
}

const PROBE_SEQ = Number.MAX_SAFE_INTEGER, PROBE_NONCE = "00000000"
const invalid = (message: string): RequestError => new RequestError("INVALID", message)
const matching = <T extends { messageId: string }>(values: T[], ref: string): T[] => values.filter(value => ref.length === 36 ? value.messageId === ref : value.messageId.startsWith(ref))

function single<T>(found: T[], ref: string, missing: () => RequestError): T {
  if (found.length === 0) throw missing()
  if (found.length > 1) throw invalid(ambiguousRef(ref))
  return found[0]!
}

function checkText(text: string): void {
  if (!text.trim()) throw invalid(EMPTY_TEXT)
  if (Buffer.byteLength(text) > MESSAGE_TEXT_BYTES) throw invalid(TEXT_TOO_LARGE)
}

function sentState(record: SentRecord): MessageRow["state"] {
  if (record.state === "closed") return record.outcome === "failed" || record.outcome === "expired" ? "failed" : "closed"
  if (record.approvalAt !== null) return "waiting for approval"
  if (record.replies > 0) return "replied"
  return record.state === "sending" ? "delivering" : "working"
}

export function createMessageCommands(input: MessageCommandsInput): MessageCommands {
  const { hostId, core, records, queues, exchange, outboxes } = input
  const now = input.now ?? Date.now, deadlineMs = input.deadlineMs ?? SEND_DEADLINE_MS
  const stamp = (): string => new Date(now()).toISOString()
  const live = (agentId: string): boolean => core.liveAgents().some(agent => agent.agentId === agentId)
  const child = async (agentId: string): Promise<boolean> => await outboxes.read(agentId) !== null

  async function locate(target: string): Promise<AgentAddress> {
    try { return await input.resolve(target, "local") } catch {}
    await input.ready?.()
    return input.resolve(target, "any")
  }

  async function firstAttempt(item: MessageItem, to: AgentAddress, started: number): Promise<"accepted" | "pending"> {
    let settled = false, late = false, timer: NodeJS.Timeout | undefined
    const attempt = async (value: MessageItem): Promise<StoreResult | "pending"> => {
      let result: StoreResult | "pending"
      try { result = await input.attempt(value, to) } catch (error) {
        settled = true
        if (late && !await records.tombstones.has("sent", value.key.messageId)) return "pending"
        throw error
      }
      settled = true
      if (late && result === "pending" && await records.tombstones.has("sent", value.key.messageId)) throw new RequestError("INVALID", SENDER_CLOSED)
      if (!late && result !== "pending" && result.state === "gone") throw new RequestError("NOT_FOUND", result.reason ?? unknownAgent(to.agentId, to.host))
      return result
    }
    const deadline = new Promise<"late">(resolve => {
      timer = setTimeout(() => { if (!settled) { late = true; resolve("late") } }, Math.max(0, deadlineMs - (performance.now() - started)))
      timer.unref()
    })
    const run = exchange.firstAttempt(item, attempt)
    try {
      const outcome = await Promise.race([run, deadline])
      if (outcome === "late") { void run.catch(() => undefined); return "pending" }
      if (outcome === "pending") return "pending"
      if (outcome.state === "gone") throw new RequestError("NOT_FOUND", outcome.reason ?? unknownAgent(to.agentId, to.host))
      return "accepted"
    } finally { clearTimeout(timer) }
  }

  async function received(callerAgentId: string, ref: string): Promise<ReceivedRecord> {
    const own = (await records.received.list()).filter(record => record.receiverAgentId === callerAgentId)
    return single(matching(own, ref), ref, () => new RequestError("NOT_FOUND", notReceived(ref)))
  }

  return {
    async send(callerAgentId, target, text) {
      const started = performance.now()
      if (!live(callerAgentId)) throw invalid(OUTSIDE_AGENT)
      if ((await records.host()).pool === true || await child(callerAgentId)) throw invalid(CHILDREN_REFUSED)
      checkText(text)
      const to = await locate(target)
      if (to.agentId === callerAgentId) throw invalid(SELF_MESSAGE)
      if (to.hostId === hostId && await child(to.agentId)) throw invalid(CHILDREN_REFUSED)
      const hop = await input.hopOf(callerAgentId)
      if (hop > HOP_LIMIT) throw invalid(HOP_LIMIT_REACHED)
      if (performance.now() - started >= deadlineMs) throw new RequestError("UNAVAILABLE", unreachable(to.host))
      const messageId = randomUUID(), at = stamp()
      const item: Omit<MessageItem, "seq" | "createdAt"> = { key: { senderHostId: hostId, senderAgentId: callerAgentId, messageId, kind: "request", n: 0 }, receiver: { hostId: to.hostId, agentId: to.agentId }, hop, nonce: newNonce(text), text, final: false, status: "reply", stopReason: null, dropped: 0, count: 0 }
      if (encodedBytes({ ...item, seq: PROBE_SEQ, createdAt: at }) > ITEM_BYTES) throw invalid(ENCODED_TOO_LARGE)
      await records.sent.put({ version: 1, messageId, senderAgentId: callerAgentId, to, hop, state: "sending", outcome: null, replies: 0, notices: 0, approvalAt: null, createdAt: at, activityAt: at })
      let stored: MessageItem
      try { stored = await queues.outbox.add(item) } catch (error) {
        await records.sent.remove(messageId)
        throw error
      }
      if (await exchange.blocked(stored)) return { state: "pending", messageId, to }
      return { state: await firstAttempt(stored, to, started), messageId, to }
    },
    async reply(callerAgentId, messageRef, text, final) {
      const record = await received(callerAgentId, messageRef)
      if (record.state === "closed") {
        if (record.closedReason === "closed") throw invalid(SENDER_CLOSED)
        if (record.closedReason === "gone" || record.closedReason === "removed") throw invalid(senderGone(record.messageId))
        throw invalid(alreadyClosed(record.messageId))
      }
      checkText(text)
      const probe: MessageItem = { key: { senderHostId: record.sender.hostId, senderAgentId: record.sender.agentId, messageId: record.messageId, kind: "reply", n: record.replies + 1 }, receiver: { hostId, agentId: callerAgentId }, seq: PROBE_SEQ, createdAt: stamp(), hop: record.hop, nonce: PROBE_NONCE, text, final, status: "reply", stopReason: null, dropped: 0, count: 0 }
      if (encodedBytes(probe) > ITEM_BYTES) throw invalid(ENCODED_TOO_LARGE)
      const running = core.liveAgents().find(agent => agent.agentId === callerAgentId)?.running
      const latest = running ? [...running].at(-1) : undefined
      if (latest !== undefined && latest === record.handling) await records.received.update(record.messageId, value => { value.repliedInTurn = true })
      const reply = await exchange.respond(record, { text: cutReply(text), final, status: "reply", stopReason: null })
      return { state: "replied", messageId: record.messageId, reply, final }
    },
    async list(callerAgentId) {
      const rows: MessageRow[] = []
      for (const record of await records.sent.list()) {
        if (record.senderAgentId !== callerAgentId) continue
        rows.push({ messageId: record.messageId, direction: "sent", other: record.to, state: sentState(record), replies: record.replies, createdAt: record.createdAt, activityAt: record.activityAt })
      }
      for (const record of await records.received.list()) {
        if (record.receiverAgentId !== callerAgentId || record.state === "closed") continue
        let state: MessageRow["state"]
        if (record.state === "delivering") state = "delivering"
        else if (record.state === "working" && await input.waiting?.(record.messageId)) state = "waiting for approval"
        else if (record.state === "open" && record.replies > 0) state = "replied"
        else state = "working"
        rows.push({ messageId: record.messageId, direction: "received", other: { agentId: record.sender.agentId, hostId: record.sender.hostId, host: record.from.host, name: record.from.name }, state, replies: record.replies, createdAt: record.createdAt, activityAt: record.activityAt })
      }
      rows.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.messageId < b.messageId ? -1 : 1)
      return { state: "messages", messages: rows }
    },
    async close(callerAgentId, messageRef) {
      const sent = matching((await records.sent.list()).filter(record => record.senderAgentId === callerAgentId), messageRef)
      if (sent.length === 0) {
        const own = matching((await records.received.list()).filter(record => record.receiverAgentId === callerAgentId), messageRef)
        throw own.length > 0 ? invalid(ONLY_SENDER_CLOSES) : new RequestError("NOT_FOUND", notSent(messageRef))
      }
      const record = single(sent, messageRef, () => new RequestError("NOT_FOUND", notSent(messageRef)))
      const { messageId } = record
      if (record.state === "closed") return { state: "closed", messageId }
      await records.tombstones.add("sent", messageId)
      await exchange.withdraw(messageId, ["request"])
      await queues.outbox.add({ key: { senderHostId: hostId, senderAgentId: callerAgentId, messageId, kind: "close", n: 0 }, receiver: { hostId: record.to.hostId, agentId: record.to.agentId }, hop: record.hop, nonce: newNonce(SENDER_CLOSED), text: SENDER_CLOSED, final: false, status: "reply", stopReason: null, dropped: 0, count: 0 })
      await queues.inbox.dropMessage(messageId, callerAgentId)
      await records.sent.remove(messageId)
      core.touch()
      return { state: "closed", messageId }
    },
  }
}