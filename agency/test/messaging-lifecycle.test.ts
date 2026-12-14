import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExchange } from "../src/messaging/exchange.js"
import { createLifecycle } from "../src/messaging/lifecycle.js"
import { EXPIRED_REASON, EXPIRY_MS, RECEIVER_FORGOTTEN, RETAIN_MS, SENDER_FORGOTTEN, expiredPrompt, hostRemoved, shortId, type FromLabel, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords, markForgotten } from "../src/messaging/records.js"
import { beta, gamma, messageItem, own, receivedRecord, requestItem, sentRecord } from "./messaging-support.js"

const SCOUT: FromLabel = { name: "scout", host: "beta" }
const START = Date.parse("2026-12-11T00:00:00.000Z")
const at = (time: number): string => new Date(time).toISOString()

async function world() {
  const root = await mkdtemp(join(tmpdir(), "agency-lifecycle-"))
  const clock = { now: START }
  const now = (): number => clock.now
  const records = createRecords(root, now), queues = createQueues(root, now)
  const indexed = new Set<string>()
  const events: ({ type: string } & Record<string, unknown>)[] = []
  const exchange = createExchange({
    hostId: own, records, queues, now,
    restorable: async agentId => indexed.has(agentId),
    known: async agentId => indexed.has(agentId),
    child: async () => false,
    label: async () => ({ name: null, host: "laptop" }),
    hostLabel: async () => "laptop",
    changed: () => undefined,
    log: event => { events.push(event) },
  })
  const lifecycle = createLifecycle({ hostId: own, records, queues, exchange, now, log: event => { events.push(event) } })
  return { root, clock, records, queues, exchange, lifecycle, indexed, events }
}

type World = Awaited<ReturnType<typeof world>>
type Address = { agentId: string; hostId: string; host: string; name: string | null }

async function accepted(w: World, sender: string, to: Address) {
  const record = sentRecord({ senderAgentId: sender, to, state: "accepted", createdAt: at(w.clock.now), activityAt: at(w.clock.now) })
  await w.records.sent.put(record)
  return record
}

async function storedRequest(w: World, receiver: string, senderHostId = beta): Promise<MessageItem> {
  w.indexed.add(receiver)
  const item = requestItem({ sender: { hostId: senderHostId }, receiver: { agentId: receiver } })
  assert.equal((await w.exchange.store(item, SCOUT)).state, "stored")
  return item
}

async function delivered(w: World, receiver: string, item: MessageItem): Promise<void> {
  await w.queues.inbox.remove(receiver, [item.key])
  await w.records.received.update(item.key.messageId, value => { value.state = "open" })
}

const replyTo = (sender: string, to: Address, messageId: string, n = 1): MessageItem =>
  messageItem("reply", { sender: { hostId: own, agentId: sender }, receiver: { hostId: to.hostId, agentId: to.agentId }, messageId, n }, own, to.hostId)

test("a message with no activity for 7 days expires on the sender's host, and a reply resets the clock", async () => {
  const w = await world(), sender = randomUUID(), to = { agentId: randomUUID(), hostId: beta, host: "beta", name: "rover" }
  w.indexed.add(sender)
  const record = await accepted(w, sender, to)
  w.clock.now = START + EXPIRY_MS - 1
  await w.lifecycle.tick()
  assert.equal((await w.records.sent.get(record.messageId))?.state, "accepted")
  assert.equal((await w.exchange.store(replyTo(sender, to, record.messageId), SCOUT)).state, "stored")
  const replied = w.clock.now
  assert.equal((await w.records.sent.get(record.messageId))?.activityAt, at(replied))
  w.clock.now = replied + EXPIRY_MS
  await w.lifecycle.tick()
  assert.equal((await w.records.sent.get(record.messageId))?.state, "accepted")
  assert.deepEqual(await w.queues.outbox.list(), [])
  w.clock.now = replied + EXPIRY_MS + 1
  await w.lifecycle.tick()
  await w.lifecycle.tick()
  const closed = await w.records.sent.get(record.messageId)
  assert.deepEqual([closed?.state, closed?.outcome], ["closed", "expired"])
  assert.equal(await w.records.tombstones.has("sent", record.messageId), true)
  const final = (await w.queues.inbox.list(sender)).filter(entry => entry.item.final)
  assert.equal(final.length, 1)
  assert.deepEqual([final[0]!.item.key.n, final[0]!.item.status, final[0]!.item.text, final[0]!.from], [2, "failed", EXPIRED_REASON, { name: "rover", host: "beta" }])
  const outbox = await w.queues.outbox.list()
  assert.deepEqual(outbox.map(item => [item.key.kind, item.key.messageId, item.receiver.hostId, item.receiver.agentId]), [["expired", record.messageId, beta, to.agentId]])
})

test("an expired message still being sent withdraws its request and keeps only the expired item", async () => {
  const w = await world(), sender = randomUUID(), to = { agentId: randomUUID(), hostId: beta, host: "beta", name: null }
  const record = sentRecord({ senderAgentId: sender, to, state: "sending", createdAt: at(START), activityAt: at(START) })
  await w.records.sent.put(record)
  await w.queues.outbox.add(messageItem("request", { sender: { hostId: own, agentId: sender }, receiver: { hostId: beta, agentId: to.agentId }, messageId: record.messageId }, own, beta))
  w.clock.now = START + EXPIRY_MS + 1
  await w.lifecycle.tick()
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key.kind), ["expired"])
  assert.equal((await w.records.sent.get(record.messageId))?.outcome, "expired")
})

test("an expired item closes the receiver's record and tells a receiver that had the request", async () => {
  const w = await world(), receiver = randomUUID()
  const had = await storedRequest(w, receiver), waiting = await storedRequest(w, receiver)
  await delivered(w, receiver, had)
  for (const item of [had, waiting]) {
    const expired = messageItem("expired", { sender: { hostId: beta, agentId: item.key.senderAgentId }, receiver: { agentId: receiver }, messageId: item.key.messageId, text: EXPIRED_REASON })
    assert.equal((await w.exchange.store(expired, SCOUT)).state, "stored")
    const record = await w.records.received.get(item.key.messageId)
    assert.deepEqual([record?.state, record?.closedReason], ["closed", "expired"])
  }
  const entries = await w.queues.inbox.list(receiver)
  assert.deepEqual(entries.map(entry => [entry.item.key.kind, entry.item.key.messageId]), [["expired", had.key.messageId]])
  assert.ok(expiredPrompt(entries[0]!.item, entries[0]!.from).startsWith("[Agency message " + shortId(had.key.messageId) + " · expired · from scout · beta]"))
})

test("on one host, an expiry gives the sender its failed reply and the receiver its notice", async () => {
  const w = await world(), a = randomUUID(), b = randomUUID()
  w.indexed.add(a)
  w.indexed.add(b)
  const record = sentRecord({ senderAgentId: a, to: { agentId: b, hostId: own, host: "laptop", name: null }, state: "sending", createdAt: at(START), activityAt: at(START) })
  await w.records.sent.put(record)
  const request = await w.queues.outbox.add(messageItem("request", { sender: { hostId: own, agentId: a }, receiver: { hostId: own, agentId: b }, messageId: record.messageId }, own, own))
  await w.exchange.moveLocal()
  assert.equal((await w.records.sent.get(record.messageId))?.state, "accepted")
  await delivered(w, b, request)
  w.clock.now = START + EXPIRY_MS + 1
  await w.lifecycle.tick()
  await w.exchange.moveLocal()
  assert.deepEqual(await w.queues.outbox.list(), [])
  assert.deepEqual((await w.queues.inbox.list(a)).map(entry => [entry.item.key.kind, entry.item.final, entry.item.status, entry.item.text]), [["reply", true, "failed", EXPIRED_REASON]])
  assert.deepEqual((await w.queues.inbox.list(b)).map(entry => [entry.item.key.kind, entry.item.key.messageId]), [["expired", record.messageId]])
  assert.equal((await w.records.received.get(record.messageId))?.closedReason, "expired")
})

test("tombstones, closed received records and unconfirmed keys are pruned after 30 days", async () => {
  const w = await world(), receiver = randomUUID(), sent = randomUUID(), removedHost = "d".repeat(64)
  const item = await storedRequest(w, receiver)
  await w.records.tombstones.add("sent", sent)
  await w.records.received.update(item.key.messageId, value => { value.state = "closed"; value.closedReason = "replied"; value.activityAt = at(START) })
  await w.records.tombstones.add("received", item.key.messageId)
  await w.queues.inbox.remove(receiver, [item.key])
  await w.records.setHost(value => { value.removed[removedHost] = at(START) })
  const kept = async () => [await w.records.tombstones.has("sent", sent), await w.records.tombstones.has("received", item.key.messageId), await w.queues.seen.has(beta, item.key), await w.records.received.get(item.key.messageId) !== null, Object.keys((await w.records.host()).removed)]
  w.clock.now = START + RETAIN_MS
  await w.lifecycle.tick()
  assert.deepEqual(await kept(), [true, true, true, true, [removedHost]])
  w.clock.now = START + RETAIN_MS + 1
  await w.lifecycle.tick()
  assert.deepEqual(await kept(), [false, false, false, false, []])
})

test("forgetting a receiver sends each sender a failed reply, and forgetting a sender closes its messages toward the receivers", async () => {
  const w = await world(), receiver = randomUUID()
  const open = await storedRequest(w, receiver), waiting = await storedRequest(w, receiver), done = await storedRequest(w, receiver)
  await delivered(w, receiver, open)
  await delivered(w, receiver, done)
  await w.exchange.respond((await w.records.received.get(done.key.messageId))!, { text: "done", final: true, status: "reply", stopReason: null })
  await w.lifecycle.forgotten(receiver)
  assert.deepEqual(await w.queues.inbox.list(receiver), [])
  const replies = (await w.queues.outbox.list()).filter(item => item.key.messageId !== done.key.messageId)
  assert.deepEqual(replies.map(item => [item.key.messageId, item.key.kind, item.key.n, item.final, item.status, item.text]).sort(),
    [[open.key.messageId, "reply", 1, true, "failed", RECEIVER_FORGOTTEN], [waiting.key.messageId, "reply", 1, true, "failed", RECEIVER_FORGOTTEN]].sort())
  assert.equal((await w.queues.outbox.list()).filter(item => item.key.messageId === done.key.messageId).length, 1)
  for (const item of [open, waiting]) assert.equal((await w.records.received.get(item.key.messageId))?.state, "closed")

  const sender = randomUUID(), target = { agentId: randomUUID(), hostId: beta, host: "beta", name: null }
  w.indexed.add(sender)
  const answered = await accepted(w, sender, target)
  await w.exchange.store(replyTo(sender, target, answered.messageId), SCOUT)
  const sending = sentRecord({ senderAgentId: sender, to: target, state: "sending" })
  await w.records.sent.put(sending)
  await w.queues.outbox.add(messageItem("request", { sender: { hostId: own, agentId: sender }, receiver: { hostId: beta, agentId: target.agentId }, messageId: sending.messageId }, own, beta))
  await w.lifecycle.forgotten(sender)
  assert.deepEqual(await w.queues.inbox.list(sender), [])
  const closes = (await w.queues.outbox.list()).filter(item => item.key.senderAgentId === sender)
  assert.deepEqual(closes.map(item => [item.key.messageId, item.key.kind, item.text, item.receiver.agentId]).sort(),
    [[answered.messageId, "close", SENDER_FORGOTTEN, target.agentId], [sending.messageId, "close", SENDER_FORGOTTEN, target.agentId]].sort())
  for (const record of [answered, sending]) {
    assert.equal(await w.records.tombstones.has("sent", record.messageId), true)
    assert.equal(await w.records.sent.get(record.messageId), null)
  }
  assert.equal((await w.exchange.store(replyTo(sender, target, answered.messageId, 2), SCOUT)).state, "dropped")
})

test("a forget marked while the Handler was stopped is applied at the next start", async () => {
  const w = await world(), receiver = randomUUID()
  const item = await storedRequest(w, receiver)
  await markForgotten(w.root, receiver)
  await w.lifecycle.start()
  assert.deepEqual(await w.records.forgotten(), [])
  assert.deepEqual(await w.queues.inbox.list(receiver), [])
  assert.deepEqual((await w.queues.outbox.list()).map(value => [value.key.messageId, value.status, value.text]), [[item.key.messageId, "failed", RECEIVER_FORGOTTEN]])
})

test("a removed host closes sent records toward it with a failed reply, closes received records from it, and drops its seen keys", async () => {
  const w = await world(), sender = randomUUID(), receiver = randomUUID()
  const toGamma = await accepted(w, sender, { agentId: randomUUID(), hostId: gamma, host: "gamma", name: null })
  const toBeta = await accepted(w, sender, { agentId: randomUUID(), hostId: beta, host: "beta", name: null })
  const fromGamma = await storedRequest(w, receiver, gamma), fromBeta = await storedRequest(w, receiver, beta)
  await w.records.received.put(receivedRecord({ sender: { hostId: gamma, agentId: randomUUID() }, state: "closed", closedReason: "replied" }))
  await w.lifecycle.removed([gamma])
  assert.deepEqual((await w.queues.inbox.list(sender)).map(entry => [entry.item.key.messageId, entry.item.final, entry.item.status, entry.item.text]), [[toGamma.messageId, true, "failed", hostRemoved("gamma")]])
  assert.deepEqual([(await w.records.sent.get(toGamma.messageId))?.outcome, (await w.records.sent.get(toBeta.messageId))?.state], ["failed", "accepted"])
  const closed = await w.records.received.get(fromGamma.key.messageId)
  assert.deepEqual([closed?.state, closed?.closedReason], ["closed", "removed"])
  assert.equal(await w.records.tombstones.has("received", fromGamma.key.messageId), true)
  assert.equal((await w.records.received.get(fromBeta.key.messageId))?.state, "delivering")
  assert.deepEqual((await w.queues.inbox.list(receiver)).map(entry => entry.item.key.messageId), [fromBeta.key.messageId])
  assert.deepEqual([await w.queues.seen.has(gamma, fromGamma.key), await w.queues.seen.has(beta, fromBeta.key)], [false, true])
  assert.deepEqual(await w.queues.outbox.list(), [])
})

test("a removed host's outbox items are withdrawn, so a host whose only traffic was with it can empty", async () => {
  const w = await world(), sender = randomUUID(), receiver = randomUUID()
  const to = { agentId: randomUUID(), hostId: gamma, host: "gamma", name: null }
  const record = sentRecord({ senderAgentId: sender, to, createdAt: at(w.clock.now), activityAt: at(w.clock.now) })
  await w.records.sent.put(record)
  await w.queues.outbox.add(messageItem("request", { sender: { hostId: own, agentId: sender }, receiver: { hostId: gamma, agentId: to.agentId }, messageId: record.messageId }, own, gamma))
  const fromGamma = await storedRequest(w, receiver, gamma)
  const answer = (hostId: string, agentId: string, messageId: string) => messageItem("reply", { sender: { hostId, agentId }, receiver: { hostId: own, agentId: receiver }, messageId }, hostId, own)
  await w.queues.outbox.add(answer(gamma, fromGamma.key.senderAgentId, fromGamma.key.messageId))
  const keep = await w.queues.outbox.add(answer(beta, randomUUID(), randomUUID()))
  await w.lifecycle.removed([gamma])
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key), [keep.key])
  assert.deepEqual(w.events.filter(event => event.type === "message_reply_dropped").map(event => [event.messageId, event.hostId]), [[fromGamma.key.messageId, gamma]])
  await w.queues.outbox.remove([keep.key])
  await w.queues.inbox.dropAgent(sender)
  assert.equal(await w.exchange.empty(), true)
})