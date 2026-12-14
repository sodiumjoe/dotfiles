import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RequestError } from "../src/live/errors.js"
import { createExchange, type StoreResult } from "../src/messaging/exchange.js"
import { CHILDREN_REFUSED, ITEM_BYTES, SENDER_CLOSED, SENDER_FORGOTTEN, encodedBytes, inboxFull, shortId, unknownAgent, type FromLabel, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords } from "../src/messaging/records.js"
import { beta, closeItem, gamma, messageItem, own, receivedRecord, replyItem, requestItem, sentRecord } from "./messaging-support.js"

const SCOUT: FromLabel = { name: "scout", host: "beta" }
const START = Date.parse("2026-12-11T00:00:00.000Z")

async function world() {
  const root = await mkdtemp(join(tmpdir(), "agency-exchange-"))
  const records = createRecords(root), queues = createQueues(root)
  const live = new Set<string>(), indexed = new Set<string>(), children = new Set<string>(), labels = new Map<string, FromLabel>()
  const events: ({ type: string } & Record<string, unknown>)[] = []
  const clock = { now: START, changes: 0 }
  const exchange = createExchange({
    hostId: own, records, queues,
    restorable: async agentId => live.has(agentId) || indexed.has(agentId),
    known: async agentId => live.has(agentId) || indexed.has(agentId),
    child: async agentId => children.has(agentId),
    label: async agentId => labels.get(agentId) ?? { name: null, host: "laptop" },
    hostLabel: async () => "laptop",
    now: () => clock.now,
    changed: () => { clock.changes++ },
    log: event => { events.push(event) },
  })
  return { root, records, queues, exchange, live, indexed, children, labels, events, clock }
}

type World = Awaited<ReturnType<typeof world>>
type Address = { agentId: string; hostId: string; host: string; name: string | null }

async function send(w: World, sender: string, to: Address, extra: Partial<MessageItem> = {}): Promise<MessageItem> {
  const item = messageItem("request", { sender: { hostId: own, agentId: sender }, receiver: { hostId: to.hostId, agentId: to.agentId }, ...extra }, own, to.hostId)
  await w.records.sent.put(sentRecord({ messageId: item.key.messageId, senderAgentId: sender, to }))
  return w.queues.outbox.add(item)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test("a request is stored once, a repeat is known, and a confirmed key is forgotten", async () => {
  const w = await world(), receiver = randomUUID()
  w.live.add(receiver)
  const item = requestItem({ receiver: { agentId: receiver }, hop: 3 })
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "stored", reason: null })
  assert.ok(w.clock.changes > 0)
  assert.deepEqual(await w.exchange.store(item, { name: "other", host: "beta" }), { state: "known", reason: null })
  const entries = await w.queues.inbox.list(receiver)
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0]?.from, SCOUT)
  assert.deepEqual(entries[0]?.item.key, item.key)
  const record = await w.records.received.get(item.key.messageId)
  assert.equal(record?.state, "delivering")
  assert.equal(record?.receiverAgentId, receiver)
  assert.deepEqual(record?.sender, { hostId: beta, agentId: item.key.senderAgentId })
  assert.deepEqual(record?.from, SCOUT)
  assert.equal(record?.hop, 3)
  assert.equal(await w.queues.seen.has(beta, item.key), true)
  await w.exchange.confirm(beta, [item.key])
  assert.equal(await w.queues.seen.has(beta, item.key), false)
  await assert.rejects(w.exchange.store(requestItem({ receiver: { hostId: gamma, agentId: receiver } }), SCOUT), { code: "INVALID", message: "invalid message item" })
})

test("a request to an unknown agent is gone, to a child or on a pool box is refused, and to a full inbox is BUSY", async () => {
  const w = await world(), receiver = randomUUID(), child = randomUUID(), ghost = randomUUID()
  w.indexed.add(receiver)
  w.children.add(child)
  w.live.add(child)
  assert.deepEqual(await w.exchange.store(requestItem({ receiver: { agentId: ghost } }), SCOUT), { state: "gone", reason: "agent " + shortId(ghost) + " is not known on laptop" })
  await assert.rejects(w.exchange.store(requestItem({ receiver: { agentId: child } }), SCOUT), { code: "INVALID", message: "delegation children cannot use messaging yet" })
  for (let index = 0; index < 20; index++) assert.equal((await w.exchange.store(requestItem({ receiver: { agentId: receiver } }), SCOUT)).state, "stored")
  const extra = requestItem({ receiver: { agentId: receiver } })
  await assert.rejects(w.exchange.store(extra, SCOUT), { code: "BUSY", message: "the inbox of agent " + shortId(receiver) + " on laptop is full" })
  assert.equal(await w.queues.inbox.requests(receiver), 20)
  assert.equal(await w.records.received.get(extra.key.messageId), null)
  assert.equal(await w.queues.seen.has(beta, extra.key), false)
  await w.records.setHost(value => { value.pool = true })
  const pooled = randomUUID()
  w.live.add(pooled)
  await assert.rejects(w.exchange.store(requestItem({ receiver: { agentId: pooled } }), SCOUT), { code: "INVALID", message: CHILDREN_REFUSED })
  assert.deepEqual(await w.queues.inbox.list(child), [])
  assert.deepEqual(await w.queues.inbox.list(pooled), [])
  assert.deepEqual(await w.queues.inbox.list(ghost), [])
})

test("concurrent stores to one inbox never pass 20 undelivered requests", async () => {
  const w = await world(), receiver = randomUUID()
  w.live.add(receiver)
  const results = await Promise.allSettled(Array.from({ length: 25 }, () => w.exchange.store(requestItem({ receiver: { agentId: receiver } }), SCOUT)))
  assert.equal(results.filter(result => result.status === "fulfilled" && result.value.state === "stored").length, 20)
  const refused = results.filter(result => result.status === "rejected")
  assert.equal(refused.length, 5)
  for (const result of refused) {
    assert.ok(result.reason instanceof RequestError)
    assert.equal(result.reason.code, "BUSY")
    assert.equal(result.reason.message, inboxFull(receiver, "laptop"))
  }
  assert.equal(await w.queues.inbox.requests(receiver), 20)
  assert.equal((await w.records.received.list()).length, 20)
})

test("a reply updates the sent record, a final reply closes it, and a reply for a tombstoned message is dropped", async () => {
  const w = await world(), sender = randomUUID(), replier = randomUUID()
  w.live.add(sender)
  const to = { agentId: replier, hostId: beta, host: "beta", name: "scout" }
  const record = sentRecord({ senderAgentId: sender, to, state: "accepted" })
  await w.records.sent.put(record)
  const reply = (n: number, extra: Partial<MessageItem> = {}) => replyItem({ sender: { agentId: sender }, receiver: { agentId: replier }, messageId: record.messageId, n, ...extra })
  w.clock.now = START + 1000
  assert.equal((await w.exchange.store(reply(1), SCOUT)).state, "stored")
  let current = await w.records.sent.get(record.messageId)
  assert.equal(current?.replies, 1)
  assert.equal(current?.activityAt, new Date(START + 1000).toISOString())
  w.clock.now = START + 2000
  assert.equal((await w.exchange.store(messageItem("approval", { sender: { agentId: sender }, receiver: { agentId: replier }, messageId: record.messageId, n: 1, count: 2 }, own, beta), SCOUT)).state, "stored")
  current = await w.records.sent.get(record.messageId)
  assert.equal(current?.approvalAt, new Date(START + 2000).toISOString())
  assert.equal(current?.replies, 1)
  assert.equal((await w.exchange.store(reply(2), SCOUT)).state, "stored")
  current = await w.records.sent.get(record.messageId)
  assert.equal(current?.approvalAt, null)
  assert.equal(current?.replies, 2)
  assert.equal(current?.state, "accepted")
  assert.equal((await w.exchange.store(reply(3, { final: true }), SCOUT)).state, "stored")
  current = await w.records.sent.get(record.messageId)
  assert.equal(current?.state, "closed")
  assert.equal(current?.outcome, "replied")
  assert.equal(await w.records.tombstones.has("sent", record.messageId), true)
  const late = reply(4)
  assert.deepEqual(await w.exchange.store(late, SCOUT), { state: "dropped", reason: null })
  assert.ok(w.events.some(event => event.type === "message_item_dropped" && event.messageId === record.messageId))
  assert.equal(await w.queues.seen.has(beta, late.key), true)
  assert.deepEqual((await w.queues.inbox.list(sender)).map(entry => [entry.item.key.kind, entry.item.key.n]), [["reply", 1], ["approval", 1], ["reply", 2], ["reply", 3]])
  const failing = sentRecord({ senderAgentId: sender, to })
  await w.records.sent.put(failing)
  assert.equal((await w.exchange.store(replyItem({ sender: { agentId: sender }, receiver: { agentId: replier }, messageId: failing.messageId, final: true, status: "failed", text: "the receiver's turn failed: BUSY" }), SCOUT)).state, "stored")
  assert.equal((await w.records.sent.get(failing.messageId))?.outcome, "failed")
  const closed = sentRecord({ senderAgentId: sender, to, state: "closed", outcome: "closed" })
  await w.records.sent.put(closed)
  assert.equal((await w.exchange.store(replyItem({ sender: { agentId: sender }, receiver: { agentId: replier }, messageId: closed.messageId }), SCOUT)).state, "dropped")
  const open = sentRecord({ senderAgentId: sender, to })
  await w.records.sent.put(open)
  await assert.rejects(w.exchange.store(replyItem({ sender: { agentId: sender }, messageId: open.messageId }), SCOUT), { code: "INVALID", message: "invalid message item" })
  await assert.rejects(w.exchange.store(replyItem({ receiver: { agentId: replier }, messageId: open.messageId }), SCOUT), { code: "INVALID", message: "invalid message item" })
  const stranger = randomUUID()
  assert.deepEqual(await w.exchange.store(replyItem({ sender: { agentId: stranger } }), SCOUT), { state: "gone", reason: unknownAgent(stranger, "laptop") })
  assert.deepEqual(await w.queues.inbox.list(stranger), [])
})

test("a reply to a stopped sender that was never indexed is stored because it has a sent record", async () => {
  const w = await world(), sender = randomUUID(), replier = randomUUID()
  const record = sentRecord({ senderAgentId: sender, to: { agentId: replier, hostId: beta, host: "beta", name: null }, state: "accepted" })
  await w.records.sent.put(record)
  const item = replyItem({ sender: { agentId: sender }, receiver: { agentId: replier }, messageId: record.messageId, final: true })
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "stored", reason: null })
  assert.deepEqual((await w.queues.inbox.list(sender)).map(entry => entry.item.key), [item.key])
})

test("a reply for a known sender with no sent record and no tombstone is dropped and logged", async () => {
  const w = await world(), sender = randomUUID(), replier = randomUUID()
  w.live.add(sender)
  const item = replyItem({ sender: { agentId: sender }, receiver: { agentId: replier } })
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "dropped", reason: null })
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  assert.deepEqual(w.events.filter(event => event.type === "message_reply_dropped").map(event => [event.messageId, event.kind, event.n]), [[item.key.messageId, "reply", item.key.n]])
  assert.equal(await w.queues.seen.has(beta, item.key), true)
})

test("a final reply whose inbox write fails is stored on the retry instead of dropped", async () => {
  const w = await world(), sender = randomUUID(), replier = randomUUID()
  const record = sentRecord({ senderAgentId: sender, to: { agentId: replier, hostId: beta, host: "beta", name: null }, state: "accepted" })
  await w.records.sent.put(record)
  const add = w.queues.inbox.add
  let failing = true
  w.queues.inbox.add = async (agentId, item, from) => {
    if (failing) { failing = false; throw new Error("disk full") }
    return add(agentId, item, from)
  }
  const item = replyItem({ sender: { agentId: sender }, receiver: { agentId: replier }, messageId: record.messageId, final: true })
  await assert.rejects(w.exchange.store(item, SCOUT), { message: "disk full" })
  assert.deepEqual(await w.exchange.store(item, SCOUT), { state: "stored", reason: null })
  assert.deepEqual((await w.queues.inbox.list(sender)).map(entry => entry.item.key), [item.key])
  assert.equal((await w.records.sent.get(record.messageId))?.outcome, "replied")
  assert.equal(await w.records.tombstones.has("sent", record.messageId), true)
})

test("a close tombstones the message and drops its undelivered request, and a late request is dropped", async () => {
  const w = await world(), receiver = randomUUID(), sender = randomUUID()
  w.live.add(receiver)
  const parties = { sender: { agentId: sender }, receiver: { agentId: receiver } }
  const request = requestItem(parties)
  await w.exchange.store(request, SCOUT)
  assert.equal((await w.exchange.store(closeItem({ ...parties, messageId: request.key.messageId }), SCOUT)).state, "stored")
  assert.equal(await w.records.tombstones.has("received", request.key.messageId), true)
  assert.deepEqual(await w.queues.inbox.list(receiver), [])
  let record = await w.records.received.get(request.key.messageId)
  assert.equal(record?.state, "closed")
  assert.equal(record?.closedReason, "closed")
  const other = requestItem(parties)
  await w.exchange.store(other, SCOUT)
  await assert.rejects(w.exchange.store(closeItem({ receiver: { agentId: receiver }, messageId: other.key.messageId }), SCOUT), { code: "INVALID", message: "invalid message item" })
  assert.equal((await w.records.received.get(other.key.messageId))?.state, "delivering")
  assert.equal(await w.records.tombstones.has("received", other.key.messageId), false)
  await w.queues.inbox.dropMessage(other.key.messageId, receiver)
  const forgotten = requestItem(parties)
  await w.exchange.store(forgotten, SCOUT)
  await w.exchange.store(closeItem({ ...parties, messageId: forgotten.key.messageId, text: SENDER_FORGOTTEN }), SCOUT)
  assert.equal((await w.records.received.get(forgotten.key.messageId))?.closedReason, "gone")
  const unseen = randomUUID()
  assert.equal((await w.exchange.store(closeItem({ ...parties, messageId: unseen }), SCOUT)).state, "stored")
  assert.equal(await w.records.tombstones.has("received", unseen), true)
  assert.deepEqual(await w.exchange.store(requestItem({ ...parties, messageId: unseen }), SCOUT), { state: "dropped", reason: null })
  assert.deepEqual(await w.queues.inbox.list(receiver), [])
  assert.equal(await w.records.received.get(unseen), null)
  assert.ok(w.events.some(event => event.type === "message_item_dropped" && event.messageId === unseen && event.kind === "request"))
  const delivered = receivedRecord({ receiverAgentId: receiver, sender: { hostId: beta, agentId: sender }, state: "open" })
  await w.records.received.put(delivered)
  const expired = messageItem("expired", { ...parties, messageId: delivered.messageId, text: "expired" })
  assert.equal((await w.exchange.store(expired, SCOUT)).state, "stored")
  record = await w.records.received.get(delivered.messageId)
  assert.equal(record?.closedReason, "expired")
  assert.deepEqual((await w.queues.inbox.list(receiver)).map(entry => entry.item.key), [expired.key])
  const waiting = requestItem(parties)
  await w.exchange.store(waiting, SCOUT)
  await w.exchange.store(messageItem("expired", { ...parties, messageId: waiting.key.messageId, text: "expired" }), SCOUT)
  assert.deepEqual((await w.queues.inbox.list(receiver)).map(entry => entry.item.key), [expired.key])
})

test("moved outcomes accept a request, turn a gone request into a failed reply for the sender, and log a gone reply", async () => {
  const w = await world(), sender = randomUUID()
  const to = { agentId: randomUUID(), hostId: beta, host: "beta", name: "scout" }
  const accepted = await send(w, sender, to), gone = await send(w, sender, to), refused = await send(w, sender, to), dropped = await send(w, sender, to)
  const reply = await w.queues.outbox.add(messageItem("reply", { receiver: { agentId: randomUUID() } }, beta, own))
  const reason = unknownAgent(to.agentId, "beta")
  w.clock.now = START + 5000
  await w.exchange.moved([
    { key: accepted.key, state: "stored", reason: null },
    { key: gone.key, state: "gone", reason },
    { key: refused.key, state: "refused", reason: CHILDREN_REFUSED },
    { key: dropped.key, state: "dropped", reason: null },
    { key: reply.key, state: "gone", reason: "agent 12345678 is not known on beta" },
  ])
  assert.deepEqual(await w.queues.outbox.list(), [])
  const first = await w.records.sent.get(accepted.key.messageId)
  assert.equal(first?.state, "accepted")
  assert.equal(first?.activityAt, new Date(START + 5000).toISOString())
  for (const item of [gone, refused]) {
    const failed = await w.records.sent.get(item.key.messageId)
    assert.equal(failed?.state, "closed")
    assert.equal(failed?.outcome, "failed")
    assert.equal(await w.records.tombstones.has("sent", item.key.messageId), true)
  }
  const closed = await w.records.sent.get(dropped.key.messageId)
  assert.equal(closed?.state, "closed")
  assert.equal(closed?.outcome, "closed")
  const entries = await w.queues.inbox.list(sender)
  assert.deepEqual(entries.map(entry => [entry.item.key.messageId, entry.item.key.kind, entry.item.final, entry.item.status, entry.item.text]), [[gone.key.messageId, "reply", true, "failed", reason], [refused.key.messageId, "reply", true, "failed", CHILDREN_REFUSED]])
  assert.deepEqual(entries[0]?.from, { name: "scout", host: "beta" })
  assert.ok(w.events.some(event => event.type === "message_reply_dropped" && event.messageId === reply.key.messageId && event.reason === "agent 12345678 is not known on beta"))
})

test("outgoing lists remote items in order per destination and stops at an item in flight, and moveLocal delivers same-host items in order", async () => {
  const w = await world(), sender = randomUUID(), local = randomUUID()
  w.live.add(local)
  w.labels.set(sender, { name: "builder", host: "laptop" })
  const toBeta = { agentId: randomUUID(), hostId: beta, host: "beta", name: null }, toGamma = { agentId: randomUUID(), hostId: gamma, host: "gamma", name: null }
  const toLocal = { agentId: local, hostId: own, host: "laptop", name: null }
  const b1 = await send(w, sender, toBeta), l1 = await send(w, sender, toLocal), g1 = await send(w, sender, toGamma), b2 = await send(w, sender, toBeta), l2 = await send(w, sender, toLocal)
  assert.deepEqual((await w.exchange.outgoing()).map(item => item.key), [b1.key, b2.key, g1.key])
  const held = deferred<StoreResult | "pending">()
  const attempt = w.exchange.firstAttempt(b1, () => held.promise)
  assert.equal(await w.exchange.blocked(b2), true)
  assert.equal(await w.exchange.blocked(g1), false)
  assert.deepEqual((await w.exchange.outgoing()).map(item => item.key), [g1.key])
  held.resolve("pending")
  assert.equal(await attempt, "pending")
  assert.deepEqual((await w.exchange.outgoing()).map(item => item.key), [b1.key, b2.key, g1.key])
  await w.exchange.moveLocal()
  const entries = await w.queues.inbox.list(local)
  assert.deepEqual(entries.map(entry => entry.item.key), [l1.key, l2.key])
  assert.deepEqual(entries.map(entry => entry.from), [{ name: "builder", host: "laptop" }, { name: "builder", host: "laptop" }])
  assert.equal((await w.records.sent.get(l1.key.messageId))?.state, "accepted")
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [b1.key, g1.key, b2.key])
})

test("moveLocal stops a destination at an error and keeps its later items", async () => {
  const w = await world(), sender = randomUUID(), local = randomUUID(), other = randomUUID()
  w.live.add(local)
  w.live.add(other)
  for (let index = 0; index < 20; index++) await w.exchange.store(requestItem({ receiver: { agentId: local } }), SCOUT)
  const toLocal = { agentId: local, hostId: own, host: "laptop", name: null }
  const first = await send(w, sender, toLocal), second = await send(w, sender, toLocal), third = await send(w, sender, { agentId: other, hostId: own, host: "laptop", name: null })
  await w.exchange.moveLocal()
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [first.key, second.key])
  assert.deepEqual((await w.queues.inbox.list(other)).map(entry => entry.item.key), [third.key])
  assert.ok(w.events.some(event => event.type === "message_move_failed" && event.messageId === first.key.messageId))
})

test("outgoing keeps a reply within one bridge frame", async () => {
  const w = await world(), sender = randomUUID()
  const to = { agentId: randomUUID(), hostId: beta, host: "beta", name: null }
  const text = "\u0001".repeat(83334)
  const first = await send(w, sender, to, { text }), second = await send(w, sender, { ...to, agentId: randomUUID() }, { text })
  assert.ok(encodedBytes(first) > 500000 && encodedBytes(first) + encodedBytes(second) > ITEM_BYTES)
  const one = await w.exchange.outgoing()
  assert.deepEqual(one.map(item => item.key), [first.key])
  await w.exchange.moved([{ key: first.key, state: "stored", reason: null }])
  const two = await w.exchange.outgoing()
  assert.deepEqual(two.map(item => item.key), [second.key])
})

test("two concurrent stores of one key store once", async () => {
  const w = await world(), receiver = randomUUID()
  w.live.add(receiver)
  const item = requestItem({ receiver: { agentId: receiver } })
  const results = await Promise.all([w.exchange.store(item, SCOUT), w.exchange.store(item, SCOUT)])
  assert.deepEqual(results.map(result => result.state).sort(), ["known", "stored"])
  assert.equal((await w.queues.inbox.list(receiver)).length, 1)
})

test("on one host, a final reply, a close and an expiry reach the other side despite their own side's tombstone", async () => {
  const w = await world(), a = randomUUID(), b = randomUUID()
  w.live.add(a)
  w.live.add(b)
  const toB = { agentId: b, hostId: own, host: "laptop", name: null }
  const first = await send(w, a, toB)
  await w.exchange.moveLocal()
  const record = (await w.records.received.get(first.key.messageId))!
  assert.equal(await w.exchange.respond(record, { text: "done", final: true, status: "reply", stopReason: "end_turn" }), 1)
  assert.equal(await w.records.tombstones.has("received", first.key.messageId), true)
  await w.exchange.moveLocal()
  assert.deepEqual((await w.queues.inbox.list(a)).map(entry => [entry.item.key.kind, entry.item.final, entry.item.text]), [["reply", true, "done"]])
  assert.equal((await w.records.sent.get(first.key.messageId))?.outcome, "replied")
  await w.queues.inbox.dropAgent(a)
  await w.queues.inbox.dropAgent(b)
  const second = await send(w, a, toB)
  await w.exchange.moveLocal()
  await w.records.tombstones.add("sent", second.key.messageId)
  await w.queues.outbox.add(messageItem("close", { sender: { hostId: own, agentId: a }, receiver: { hostId: own, agentId: b }, messageId: second.key.messageId, text: SENDER_CLOSED }, own, own))
  await w.exchange.moveLocal()
  assert.equal((await w.records.received.get(second.key.messageId))?.closedReason, "closed")
  assert.equal(await w.records.tombstones.has("received", second.key.messageId), true)
  assert.deepEqual(await w.queues.inbox.list(b), [])
  assert.deepEqual(await w.queues.outbox.list(), [])
  const third = await send(w, a, toB)
  await w.exchange.moveLocal()
  await w.queues.inbox.dropAgent(b)
  await w.records.received.update(third.key.messageId, value => { value.state = "open" })
  await w.records.tombstones.add("sent", third.key.messageId)
  await w.queues.outbox.add(messageItem("expired", { sender: { hostId: own, agentId: a }, receiver: { hostId: own, agentId: b }, messageId: third.key.messageId, text: "expired" }, own, own))
  const failed = messageItem("reply", { sender: { hostId: own, agentId: a }, receiver: { hostId: own, agentId: b }, messageId: third.key.messageId, final: true, status: "failed", text: "the message expired after 7 days without activity" }, own, own)
  await w.queues.inbox.add(a, failed, { name: null, host: "laptop" })
  await w.exchange.moveLocal()
  assert.deepEqual((await w.queues.inbox.list(a)).map(entry => entry.item.key), [failed.key])
  assert.deepEqual((await w.queues.inbox.list(b)).map(entry => entry.item.key.kind), ["expired"])
  assert.equal((await w.records.received.get(third.key.messageId))?.closedReason, "expired")
})

test("a gone outcome after the sender closed the message writes no failed reply", async () => {
  const w = await world(), sender = randomUUID()
  const item = await send(w, sender, { agentId: randomUUID(), hostId: beta, host: "beta", name: null })
  await w.records.tombstones.add("sent", item.key.messageId)
  await w.exchange.moved([{ key: item.key, state: "gone", reason: "agent 12345678 is not known on beta" }])
  assert.deepEqual(await w.queues.outbox.list(), [])
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  assert.equal((await w.records.sent.get(item.key.messageId))?.state, "sending")
})

test("a first attempt keeps a pending item, and a thrown refusal removes the item and the record", async () => {
  const w = await world(), sender = randomUUID()
  const to = { agentId: randomUUID(), hostId: beta, host: "beta", name: null }
  const pending = await send(w, sender, to)
  assert.equal(await w.exchange.firstAttempt(pending, async () => "pending"), "pending")
  assert.deepEqual((await w.exchange.outgoing()).map(item => item.key), [pending.key])
  assert.equal((await w.records.sent.get(pending.key.messageId))?.state, "sending")
  const refused = await send(w, sender, { ...to, agentId: randomUUID() })
  await assert.rejects(w.exchange.firstAttempt(refused, async () => { throw new RequestError("BUSY", inboxFull(to.agentId, "beta")) }), { code: "BUSY" })
  assert.equal(await w.records.sent.get(refused.key.messageId), null)
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [pending.key])
  const stored = await send(w, sender, { ...to, agentId: randomUUID() })
  assert.deepEqual(await w.exchange.firstAttempt(stored, async () => ({ state: "stored", reason: null })), { state: "stored", reason: null })
  await w.exchange.flushed()
  assert.equal((await w.records.sent.get(stored.key.messageId))?.state, "accepted")
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [pending.key])
  await w.exchange.withdraw(pending.key.messageId, ["request"])
  assert.deepEqual(await w.queues.outbox.list(), [])
})

test("respond numbers replies, and a final one closes the record with a received tombstone", async () => {
  const w = await world(), receiver = randomUUID(), sender = randomUUID()
  const record = receivedRecord({ receiverAgentId: receiver, sender: { hostId: beta, agentId: sender }, hop: 4 })
  await w.records.received.put(record)
  assert.equal(await w.exchange.empty(), false)
  w.clock.now = START + 7000
  assert.equal(await w.exchange.respond(record, { text: "partial", final: false, status: "reply", stopReason: null }), 1)
  let current = await w.records.received.get(record.messageId)
  assert.equal(current?.replies, 1)
  assert.equal(current?.state, "open")
  assert.equal(current?.activityAt, new Date(START + 7000).toISOString())
  assert.equal(await w.exchange.respond(current!, { text: "\u0001".repeat(200000), final: true, status: "reply", stopReason: "max_tokens" }), 2)
  current = await w.records.received.get(record.messageId)
  assert.equal(current?.state, "closed")
  assert.equal(current?.closedReason, "replied")
  assert.equal(current?.replies, 2)
  assert.equal(await w.records.tombstones.has("received", record.messageId), true)
  const items = await w.queues.outbox.list()
  assert.deepEqual(items.map(item => [item.key.kind, item.key.n, item.final, item.hop]), [["reply", 1, false, 4], ["reply", 2, true, 4]])
  assert.deepEqual(items[0]?.key, { senderHostId: beta, senderAgentId: sender, messageId: record.messageId, kind: "reply", n: 1 })
  assert.deepEqual(items[0]?.receiver, { hostId: own, agentId: receiver })
  assert.equal(items[1]?.stopReason, "max_tokens")
  assert.ok(items[1]!.text.endsWith("(reply cut at 65536 characters)"))
  assert.ok(encodedBytes(items[1]) <= ITEM_BYTES)
  assert.ok(!items[0]!.text.includes(items[0]!.nonce))
  const interrupted = receivedRecord({ receiverAgentId: receiver, sender: { hostId: beta, agentId: sender } })
  await w.records.received.put(interrupted)
  await w.exchange.respond(interrupted, { text: "the receiver's Handler closed during its turn", final: true, status: "interrupted", stopReason: null })
  assert.equal((await w.records.received.get(interrupted.messageId))?.closedReason, "interrupted")
  const raced = receivedRecord({ receiverAgentId: receiver, sender: { hostId: beta, agentId: sender } })
  await w.records.received.put({ ...raced, state: "closed", closedReason: "closed" })
  await w.exchange.respond(raced, { text: "late", final: true, status: "reply", stopReason: null })
  const kept = await w.records.received.get(raced.messageId)
  assert.equal(kept?.state, "closed")
  assert.equal(kept?.closedReason, "closed")
  await w.queues.outbox.remove((await w.queues.outbox.list()).map(item => item.key))
  assert.equal(await w.exchange.empty(), true)
})

test("a request retried after its entry left the inbox is known, and one retried after a failed inbox write is stored once", async () => {
  const w = await world(), receiver = randomUUID()
  w.live.add(receiver)
  const item = requestItem({ receiver: { agentId: receiver } })
  await w.exchange.store(item, SCOUT)
  await w.queues.inbox.remove(receiver, [item.key])
  await w.records.received.update(item.key.messageId, value => { value.state = "open"; value.replies = 1 })
  await w.queues.seen.forget(beta, [item.key])
  assert.deepEqual(await w.exchange.store(item, { name: "other", host: "beta" }), { state: "known", reason: null })
  const record = await w.records.received.get(item.key.messageId)
  assert.equal(record?.state, "open")
  assert.equal(record?.replies, 1)
  assert.deepEqual(record?.from, SCOUT)
  assert.deepEqual(await w.queues.inbox.list(receiver), [])
  assert.equal(await w.queues.seen.has(beta, item.key), true)
  const add = w.queues.inbox.add
  let failing = true
  w.queues.inbox.add = async (agentId, value, from) => {
    if (failing) { failing = false; throw new Error("disk full") }
    return add(agentId, value, from)
  }
  const second = requestItem({ receiver: { agentId: receiver } })
  await assert.rejects(w.exchange.store(second, SCOUT), { message: "disk full" })
  assert.equal((await w.records.received.get(second.key.messageId))?.state, "delivering")
  assert.deepEqual(await w.exchange.store(second, SCOUT), { state: "stored", reason: null })
  assert.deepEqual((await w.queues.inbox.list(receiver)).map(entry => entry.item.key), [second.key])
})

test("a settle that fails keeps the item for the next pass, and a failed move in one group does not stop another", async () => {
  const w = await world(), a = randomUUID(), b = randomUUID(), c = randomUUID()
  w.live.add(b)
  w.live.add(c)
  const first = await send(w, a, { agentId: b, hostId: own, host: "laptop", name: null }), second = await send(w, a, { agentId: c, hostId: own, host: "laptop", name: null })
  const update = w.records.sent.update
  let failing = true
  w.records.sent.update = async (messageId, change) => {
    if (failing && messageId === first.key.messageId) { failing = false; throw new Error("disk full") }
    return update(messageId, change)
  }
  await w.exchange.moveLocal()
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [first.key])
  assert.equal((await w.records.sent.get(first.key.messageId))?.state, "sending")
  assert.equal((await w.records.sent.get(second.key.messageId))?.state, "accepted")
  assert.deepEqual((await w.queues.inbox.list(c)).map(entry => entry.item.key), [second.key])
  assert.ok(w.events.some(event => event.type === "message_move_failed" && event.messageId === first.key.messageId && event.error === "disk full"))
  await w.exchange.moveLocal()
  assert.deepEqual(await w.queues.outbox.list(), [])
  assert.equal((await w.records.sent.get(first.key.messageId))?.state, "accepted")
  assert.deepEqual((await w.queues.inbox.list(b)).map(entry => entry.item.key), [first.key])
})

test("moveLocal turns a permanent refusal into a failed reply for the sender and moves on", async () => {
  const w = await world(), a = randomUUID(), b = randomUUID()
  w.live.add(b)
  const toB = { agentId: b, hostId: own, host: "laptop", name: "hubble" }
  const first = await send(w, a, toB), second = await send(w, a, toB)
  w.children.add(b)
  await w.exchange.moveLocal()
  assert.deepEqual(await w.queues.outbox.list(), [])
  for (const item of [first, second]) {
    const record = await w.records.sent.get(item.key.messageId)
    assert.equal(record?.state, "closed")
    assert.equal(record?.outcome, "failed")
  }
  const entries = await w.queues.inbox.list(a)
  assert.deepEqual(entries.map(entry => [entry.item.key.messageId, entry.item.final, entry.item.status, entry.item.text]), [[first.key.messageId, true, "failed", CHILDREN_REFUSED], [second.key.messageId, true, "failed", CHILDREN_REFUSED]])
  assert.deepEqual(entries[0]?.from, { name: "hubble", host: "laptop" })
  assert.deepEqual(await w.queues.inbox.list(b), [])
})

test("flushed settles when a first attempt's move fails", async () => {
  const w = await world(), sender = randomUUID()
  const item = await send(w, sender, { agentId: randomUUID(), hostId: beta, host: "beta", name: null })
  const gate = deferred<void>(), reached = deferred<void>()
  w.records.sent.update = async () => { reached.resolve(); await gate.promise; throw new Error("disk full") }
  const attempt = w.exchange.firstAttempt(item, async () => ({ state: "stored", reason: null }))
  await reached.promise
  const flushed = w.exchange.flushed()
  gate.resolve()
  await assert.rejects(attempt, { message: "disk full" })
  await flushed
  assert.deepEqual((await w.queues.outbox.list()).map(value => value.key), [item.key])
})