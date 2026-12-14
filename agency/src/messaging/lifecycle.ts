import type { Exchange } from "./exchange.js"
import { EXPIRED_REASON, EXPIRY_MS, RECEIVER_FORGOTTEN, SENDER_FORGOTTEN, hostRemoved, itemDestination, newNonce, type ItemKind, type MessageItem } from "./model.js"
import type { InboxEntry, Queues } from "./queues.js"
import type { ReceivedRecord, Records, SentRecord } from "./records.js"

export type Lifecycle = { start(): Promise<void>; tick(): Promise<void>; forgotten(agentId: string): Promise<void>; removed(hostIds: string[]): Promise<void> }
export type LifecycleInput = { hostId: string; records: Records; queues: Queues; exchange: Exchange; now?(): number; log?(event: { type: string } & Record<string, unknown>): void }

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)
const open = (value: { state: string }): boolean => value.state !== "closed"

function fromEntry(agentId: string, entry: InboxEntry): ReceivedRecord {
  const { item } = entry
  return { version: 1, messageId: item.key.messageId, receiverAgentId: agentId, sender: { hostId: item.key.senderHostId, agentId: item.key.senderAgentId }, from: entry.from, hop: item.hop, state: "delivering", handling: null, repliedInTurn: false, replies: 0, attributed: [], notices: 0, createdAt: entry.at, activityAt: entry.at, closedReason: null }
}

export function createLifecycle(input: LifecycleInput): Lifecycle {
  const { hostId, records, queues, exchange, log } = input
  const now = input.now ?? Date.now
  const stamp = (): string => new Date(now()).toISOString()
  let tail: Promise<unknown> = Promise.resolve()
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    const result = tail.then(action)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  const toReceiver = (sent: SentRecord, kind: ItemKind, text: string): Omit<MessageItem, "seq" | "createdAt"> =>
    ({ key: { senderHostId: hostId, senderAgentId: sent.senderAgentId, messageId: sent.messageId, kind, n: 0 }, receiver: { hostId: sent.to.hostId, agentId: sent.to.agentId }, hop: sent.hop, nonce: newNonce(text), text, final: false, status: "reply", stopReason: null, dropped: 0, count: 0 })

  async function expire(sent: SentRecord): Promise<void> {
    await exchange.withdraw(sent.messageId, ["request"])
    await queues.outbox.add(toReceiver(sent, "expired", EXPIRED_REASON))
    await exchange.failSender(sent.messageId, EXPIRED_REASON, "expired")
    log?.({ type: "message_expired", messageId: sent.messageId, agentId: sent.senderAgentId })
  }

  async function tickNow(): Promise<void> {
    const time = now()
    for (const sent of await records.sent.list()) {
      if (!open(sent) || !(time - Date.parse(sent.activityAt) > EXPIRY_MS)) continue
      try { await expire(sent) } catch (error) { log?.({ type: "message_expiry_failed", messageId: sent.messageId, message: errorText(error) }) }
    }
    await records.prune()
    await queues.seen.prune()
  }

  async function closeSent(sent: SentRecord): Promise<void> {
    await records.tombstones.add("sent", sent.messageId)
    await exchange.withdraw(sent.messageId, ["request"])
    await queues.outbox.add(toReceiver(sent, "close", SENDER_FORGOTTEN))
    await records.sent.remove(sent.messageId)
  }

  async function failReceived(record: ReceivedRecord): Promise<void> {
    const current = await records.received.get(record.messageId)
    if (current && !open(current)) return
    await exchange.respond(current ?? record, { text: RECEIVER_FORGOTTEN, final: true, status: "failed", stopReason: null })
  }

  async function forgottenNow(agentId: string): Promise<void> {
    const sent = (await records.sent.list()).filter(record => record.senderAgentId === agentId && open(record))
    for (const record of sent) await closeSent(record)
    const received = (await records.received.list()).filter(record => record.receiverAgentId === agentId && open(record))
    for (const record of received) await failReceived(record)
    const answered = new Set(received.map(record => record.messageId))
    for (const entry of await queues.inbox.dropAgent(agentId)) {
      if (entry.item.key.kind !== "request" || answered.has(entry.item.key.messageId)) continue
      answered.add(entry.item.key.messageId)
      await failReceived(fromEntry(agentId, entry))
    }
    log?.({ type: "message_agent_forgotten", agentId, sent: sent.length, received: answered.size })
  }

  async function startNow(): Promise<void> {
    const handled: string[] = []
    for (const agentId of await records.forgotten()) {
      try {
        await forgottenNow(agentId)
        handled.push(agentId)
      } catch (error) { log?.({ type: "message_forget_failed", agentId, message: errorText(error) }) }
    }
    await records.clearForgotten(handled)
  }

  async function removedNow(hostIds: string[]): Promise<void> {
    const gone = new Set(hostIds.filter(id => id !== hostId))
    if (gone.size === 0) return
    for (const sent of await records.sent.list()) {
      if (open(sent) && gone.has(sent.to.hostId)) await exchange.failSender(sent.messageId, hostRemoved(sent.to.host))
    }
    for (const item of await queues.outbox.list()) {
      const destination = itemDestination(item).hostId
      if (!gone.has(destination)) continue
      await exchange.withdraw(item.key.messageId, [item.key.kind])
      if (item.key.kind === "reply" || item.key.kind === "approval") log?.({ type: "message_reply_dropped", messageId: item.key.messageId, kind: item.key.kind, n: item.key.n, hostId: destination })
    }
    for (const record of await records.received.list()) {
      if (!open(record) || !gone.has(record.sender.hostId)) continue
      const at = stamp()
      await records.received.update(record.messageId, value => { value.state = "closed"; value.closedReason = "removed"; value.activityAt = at })
      await records.tombstones.add("received", record.messageId)
      await queues.inbox.dropMessage(record.messageId, record.receiverAgentId)
    }
    for (const id of gone) await queues.seen.drop(id)
    log?.({ type: "message_hosts_removed", hostIds: [...gone] })
  }

  return {
    start: () => serial(startNow),
    tick: () => serial(tickNow),
    forgotten: agentId => serial(() => forgottenNow(agentId)),
    removed: hostIds => serial(() => removedNow(hostIds)),
  }
}