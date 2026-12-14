import { RequestError } from "../live/errors.js"
import { CHILDREN_REFUSED, INBOX_REQUESTS, ITEM_BYTES, SENDER_FORGOTTEN, encodedBytes, fitItem, inboxFull, itemDestination, itemSource, keyString, newNonce, unknownAgent, type FromLabel, type ItemKey, type ItemKind, type MessageItem, type ReplyStatus } from "./model.js"
import type { Queues } from "./queues.js"
import type { ClosedReason, ReceivedRecord, Records } from "./records.js"

export type StoreResult = { state: "stored" | "known" | "dropped" | "gone"; reason: string | null }
export type MoveOutcome = { key: ItemKey; state: StoreResult["state"] | "refused"; reason: string | null }
export type Exchange = {
  store(item: MessageItem, from: FromLabel): Promise<StoreResult>
  outgoing(): Promise<MessageItem[]>
  moved(outcomes: MoveOutcome[]): Promise<void>
  confirm(sourceHostId: string, keys: ItemKey[]): Promise<void>
  moveLocal(): Promise<void>
  firstAttempt(item: MessageItem, attempt: (item: MessageItem) => Promise<StoreResult | "pending">): Promise<StoreResult | "pending">
  blocked(item: MessageItem): Promise<boolean>
  withdraw(messageId: string, kinds: ItemKind[]): Promise<void>
  respond(record: ReceivedRecord, reply: { text: string; final: boolean; status: ReplyStatus; stopReason: string | null }): Promise<number>
  notice(record: ReceivedRecord, count: number): Promise<void>
  failSender(messageId: string, reason: string, outcome?: "failed" | "expired"): Promise<void>
  empty(): Promise<boolean>
  flushed(): Promise<void>
}
export type ExchangeInput = {
  hostId: string
  records: Records
  queues: Queues
  restorable(agentId: string): Promise<boolean>
  known(agentId: string): Promise<boolean>
  child(agentId: string): Promise<boolean>
  label(agentId: string): Promise<FromLabel>
  hostLabel(): Promise<string>
  now?(): number
  changed(): void
  log?(event: { type: string } & Record<string, unknown>): void
}

const INVALID_ITEM = "invalid message item"
const CLOSED_BY: Record<ReplyStatus, ClosedReason> = { reply: "replied", failed: "failed", interrupted: "interrupted" }
const towardSender = (kind: ItemKind): boolean => kind === "reply" || kind === "approval"
const producer = (item: MessageItem): string => towardSender(item.key.kind) ? item.receiver.agentId : item.key.senderAgentId
const destinationName = (item: MessageItem): string => { const party = itemDestination(item); return party.hostId + ":" + party.agentId }
const accepted = (state: MoveOutcome["state"]): boolean => state === "stored" || state === "known"
const invalid = (): never => { throw new RequestError("INVALID", INVALID_ITEM) }
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

function groups(items: MessageItem[]): MessageItem[][] {
  const grouped = new Map<string, MessageItem[]>()
  for (const item of items) {
    const name = destinationName(item)
    grouped.set(name, [...grouped.get(name) ?? [], item])
  }
  return [...grouped.values()]
}

export function createExchange(input: ExchangeInput): Exchange {
  const { hostId, records, queues } = input
  const now = input.now ?? Date.now
  const stamp = (): string => new Date(now()).toISOString()
  const flight = new Set<string>(), settling = new Set<Promise<unknown>>()
  let tail: Promise<unknown> = Promise.resolve(), moving: Promise<unknown> = Promise.resolve()
  const queued = <T>(action: () => Promise<T>): Promise<T> => {
    const result = tail.then(action)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const inFlight = (item: MessageItem): boolean => flight.has(keyString(item.key))
  const describe = (key: ItemKey): Record<string, unknown> => ({ messageId: key.messageId, kind: key.kind, n: key.n })

  async function remember(item: MessageItem, state: "stored" | "known" | "dropped"): Promise<StoreResult> {
    await queues.seen.add(itemSource(item), item.key)
    input.changed()
    return { state, reason: null }
  }

  async function drop(item: MessageItem): Promise<StoreResult> {
    input.log?.({ type: "message_item_dropped", ...describe(item.key), sourceHostId: itemSource(item) })
    return remember(item, "dropped")
  }

  async function storeRequest(item: MessageItem, from: FromLabel): Promise<StoreResult> {
    const { key } = item, receiver = item.receiver.agentId
    const existing = await records.received.get(key.messageId)
    if (existing && (existing.receiverAgentId !== receiver || existing.sender.hostId !== key.senderHostId || existing.sender.agentId !== key.senderAgentId)) return invalid()
    if (existing && existing.state !== "delivering") return remember(item, "known")
    if ((await records.host()).pool === true || await input.child(receiver)) throw new RequestError("INVALID", CHILDREN_REFUSED)
    if (!await input.restorable(receiver)) return { state: "gone", reason: unknownAgent(receiver, await input.hostLabel()) }
    if (await queues.inbox.requests(receiver) >= INBOX_REQUESTS) throw new RequestError("BUSY", inboxFull(receiver, await input.hostLabel()))
    const at = stamp()
    if (!existing) await records.received.put({ version: 1, messageId: key.messageId, receiverAgentId: receiver, sender: { hostId: key.senderHostId, agentId: key.senderAgentId }, from, hop: item.hop, state: "delivering", handling: null, repliedInTurn: false, replies: 0, attributed: [], notices: 0, createdAt: at, activityAt: at, closedReason: null })
    await queues.inbox.add(receiver, item, from)
    return remember(item, "stored")
  }

  async function storeReply(item: MessageItem, from: FromLabel): Promise<StoreResult> {
    const { key } = item, sender = key.senderAgentId
    const sent = await records.sent.get(key.messageId)
    if (sent && (sent.senderAgentId !== sender || sent.to.agentId !== item.receiver.agentId || sent.to.hostId !== item.receiver.hostId)) return invalid()
    if (!sent && !await input.known(sender)) return { state: "gone", reason: unknownAgent(sender, await input.hostLabel()) }
    if (!sent) {
      input.log?.({ type: "message_reply_dropped", ...describe(key), sourceHostId: itemSource(item), reason: "no sent record" })
      return remember(item, "dropped")
    }
    if (sent.state === "closed") return drop(item)
    if (key.kind === "reply" && key.n <= (sent.delivered ?? 0)) return remember(item, "known")
    const closes = key.kind === "reply" && item.final
    await queues.inbox.add(sender, item, from)
    const at = stamp()
    await records.sent.update(key.messageId, value => {
      value.activityAt = at
      if (key.kind === "approval") { value.approvalAt = at; return }
      value.replies = Math.max(value.replies, key.n)
      value.approvalAt = null
      if (closes) { value.state = "closed"; value.outcome = item.status === "reply" ? "replied" : "failed" }
    })
    if (closes) await records.tombstones.add("sent", key.messageId)
    return remember(item, "stored")
  }

  async function storeClose(item: MessageItem, from: FromLabel): Promise<StoreResult> {
    const { key } = item, receiver = item.receiver.agentId
    const before = await records.received.get(key.messageId)
    if (before && (before.receiverAgentId !== receiver || before.sender.hostId !== key.senderHostId || before.sender.agentId !== key.senderAgentId)) return invalid()
    const reason: ClosedReason = key.kind === "expired" ? "expired" : item.text === SENDER_FORGOTTEN ? "gone" : "closed"
    await queues.inbox.dropMessage(key.messageId, receiver)
    if (before) {
      const at = stamp()
      await records.received.update(key.messageId, value => { value.state = "closed"; value.closedReason = reason; value.activityAt = at })
    }
    if (key.kind === "expired" && before && before.state !== "delivering") await queues.inbox.add(receiver, item, from)
    await records.tombstones.add("received", key.messageId)
    return remember(item, "stored")
  }

  async function storeNow(item: MessageItem, from: FromLabel): Promise<StoreResult> {
    const { key } = item
    if (itemDestination(item).hostId !== hostId) return invalid()
    if (await queues.seen.has(itemSource(item), key)) return { state: "known", reason: null }
    if (await records.tombstones.has(towardSender(key.kind) ? "sent" : "received", key.messageId)) return drop(item)
    if (key.kind === "request") return storeRequest(item, from)
    if (towardSender(key.kind)) return storeReply(item, from)
    return storeClose(item, from)
  }

  async function failNow(messageId: string, reason: string, outcome: "failed" | "expired" = "failed"): Promise<void> {
    const sent = await records.sent.get(messageId)
    if (sent && sent.state !== "closed" && !await records.tombstones.has("sent", messageId)) {
      const at = stamp()
      const item: MessageItem = { key: { senderHostId: hostId, senderAgentId: sent.senderAgentId, messageId, kind: "reply", n: sent.replies + 1 }, receiver: { hostId: sent.to.hostId, agentId: sent.to.agentId }, seq: 0, createdAt: at, hop: sent.hop, nonce: newNonce(reason), text: reason, final: true, status: "failed", stopReason: null, dropped: 0, count: 0 }
      await queues.inbox.add(sent.senderAgentId, item, { name: sent.to.name, host: sent.to.host })
      await records.sent.update(messageId, value => { value.state = "closed"; value.outcome = outcome; value.activityAt = at })
    }
    await records.tombstones.add("sent", messageId)
    input.changed()
  }

  async function settleRequest(outcome: MoveOutcome): Promise<void> {
    const { messageId } = outcome.key
    if (await records.tombstones.has("sent", messageId)) return
    const at = stamp()
    if (accepted(outcome.state)) {
      await records.sent.update(messageId, value => { if (value.state !== "closed") { value.state = "accepted"; value.activityAt = at } })
    } else if (outcome.state === "dropped") {
      await records.sent.update(messageId, value => { value.state = "closed"; value.outcome = "closed"; value.activityAt = at })
      await records.tombstones.add("sent", messageId)
    } else {
      await failNow(messageId, outcome.reason ?? "(no text)")
    }
  }

  async function movedNow(outcomes: MoveOutcome[]): Promise<void> {
    for (const outcome of outcomes) {
      const { key } = outcome
      if (key.kind === "request") await settleRequest(outcome)
      else if (towardSender(key.kind) && !accepted(outcome.state)) input.log?.({ type: "message_reply_dropped", ...describe(key), state: outcome.state, reason: outcome.reason })
      await queues.outbox.remove([key])
    }
    if (outcomes.length > 0) input.changed()
  }

  const store = (item: MessageItem, from: FromLabel): Promise<StoreResult> => queued(() => storeNow(item, from))
  const moved = (outcomes: MoveOutcome[]): Promise<void> => queued(() => movedNow(outcomes))

  async function moveOne(item: MessageItem): Promise<void> {
    let outcome: MoveOutcome
    try {
      const result = await store(item, await input.label(producer(item)))
      outcome = { key: item.key, state: result.state, reason: result.reason }
    } catch (error) {
      if (!(error instanceof RequestError) || error.code !== "INVALID") throw error
      outcome = { key: item.key, state: "refused", reason: error.message }
    }
    await moved([outcome])
  }

  async function moveOwn(): Promise<void> {
    const items = (await queues.outbox.list()).filter(item => itemDestination(item).hostId === hostId)
    for (const group of groups(items)) {
      for (const item of group) {
        if (inFlight(item)) break
        try { await moveOne(item) } catch (error) {
          input.log?.({ type: "message_move_failed", ...describe(item.key), error: errorText(error) })
          break
        }
      }
    }
  }

  return {
    store,
    moved,
    outgoing: async () => {
      const items = (await queues.outbox.list()).filter(item => itemDestination(item).hostId !== hostId)
      const chosen: MessageItem[] = []
      let bytes = 0
      for (const group of groups(items)) {
        for (const item of group) {
          if (inFlight(item)) break
          const size = encodedBytes(item)
          if (chosen.length > 0 && bytes + size > ITEM_BYTES) return chosen
          chosen.push(item)
          bytes += size
        }
      }
      return chosen
    },
    confirm: (sourceHostId, keys) => queued(() => queues.seen.forget(sourceHostId, keys)),
    moveLocal: () => {
      const run = moving.then(moveOwn)
      moving = run.then(() => undefined, () => undefined)
      return run
    },
    firstAttempt: async (item, attempt) => {
      const name = keyString(item.key)
      flight.add(name)
      let result: StoreResult | "pending"
      try { result = await attempt(item) } catch (error) {
        try {
          await queued(async () => {
            await queues.outbox.remove([item.key])
            if (item.key.kind === "request") await records.sent.remove(item.key.messageId)
          })
        } finally { flight.delete(name) }
        throw error
      }
      if (result === "pending") { flight.delete(name); return result }
      const settle = moved([{ key: item.key, state: result.state, reason: result.reason }]).finally(() => flight.delete(name))
      settling.add(settle)
      void settle.then(() => settling.delete(settle), () => settling.delete(settle))
      await settle
      return result
    },
    blocked: async item => {
      const name = destinationName(item)
      return (await queues.outbox.list()).some(other => other.seq < item.seq && destinationName(other) === name)
    },
    withdraw: (messageId, kinds) => queued(async () => {
      const keys = (await queues.outbox.list()).filter(item => item.key.messageId === messageId && kinds.includes(item.key.kind) && !inFlight(item)).map(item => item.key)
      if (keys.length === 0) return
      await queues.outbox.remove(keys)
      input.changed()
    }),
    respond: (record, reply) => queued(async () => {
      const current = await records.received.get(record.messageId) ?? record
      const n = current.replies + 1
      await queues.outbox.add(fitItem({ key: { senderHostId: current.sender.hostId, senderAgentId: current.sender.agentId, messageId: current.messageId, kind: "reply", n }, receiver: { hostId, agentId: current.receiverAgentId }, hop: current.hop, nonce: newNonce(reply.text), text: reply.text, final: reply.final, status: reply.status, stopReason: reply.stopReason, dropped: 0, count: 0 }))
      const at = stamp()
      await records.received.update(current.messageId, value => {
        value.replies = Math.max(value.replies, n)
        value.activityAt = at
        if (reply.final && value.state !== "closed") { value.state = "closed"; value.closedReason = CLOSED_BY[reply.status] }
      })
      if (reply.final) await records.tombstones.add("received", current.messageId)
      input.changed()
      return n
    }),
    notice: (record, count) => queued(async () => {
      if ((await records.received.get(record.messageId))?.state === "closed") return
      await queues.outbox.add({ key: { senderHostId: record.sender.hostId, senderAgentId: record.sender.agentId, messageId: record.messageId, kind: "approval", n: record.notices }, receiver: { hostId, agentId: record.receiverAgentId }, hop: record.hop, nonce: newNonce(""), text: "", final: false, status: "reply", stopReason: null, dropped: 0, count })
      const at = stamp()
      await records.received.update(record.messageId, value => { value.activityAt = at })
      input.changed()
    }),
    failSender: (messageId, reason, outcome) => queued(() => failNow(messageId, reason, outcome)),
    empty: async () => {
      if (!await queues.empty()) return false
      const open = (value: { state: string }): boolean => value.state !== "closed"
      return !(await records.sent.list()).some(open) && !(await records.received.list()).some(open)
    },
    flushed: async () => {
      for (;;) {
        const pending = [tail, moving, ...settling]
        await Promise.allSettled(pending)
        if (pending[0] === tail && pending[1] === moving && settling.size === 0) return
      }
    },
  }
}