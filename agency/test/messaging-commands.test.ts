import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { delay, until } from "./control-support.js"
import { beta, own, receivedRecord, replyItem, sentRecord } from "./messaging-support.js"
import type { OutboxStore } from "../src/delegation/outbox.js"
import type { LiveCore } from "../src/live/core.js"
import { RequestError } from "../src/live/errors.js"
import type { AgentAddress } from "../src/names/hub.js"
import { createMessageCommands, type MessageCommands } from "../src/messaging/commands.js"
import { createExchange, type StoreResult } from "../src/messaging/exchange.js"
import { CHILDREN_REFUSED, EMPTY_TEXT, ENCODED_TOO_LARGE, HOP_LIMIT_REACHED, ONLY_SENDER_CLOSES, OUTSIDE_AGENT, SELF_MESSAGE, SENDER_CLOSED, TEXT_TOO_LARGE, alreadyClosed, ambiguousRef, inboxFull, notReceived, notSent, senderGone, shortId, unknownAgent, unreachable, type FromLabel, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords, type ReceivedRecord, type SentRecord } from "../src/messaging/records.js"

const LAPTOP: FromLabel = { name: null, host: "laptop" }
const AMBIGUOUS = "the name dup is ambiguous: agent 11111111 on laptop, agent 22222222 on beta"
type Attempt = (item: MessageItem, to: AgentAddress) => Promise<StoreResult | "pending">

async function unit(t: TestContext, options: { ready?(): Promise<void>; deadlineMs?: number; waiting?(messageId: string): Promise<boolean> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agency-commands-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const records = createRecords(root), queues = createQueues(root)
  const A: string = randomUUID(), B: string = randomUUID(), K: string = randomUUID(), local = [A, B, K]
  const running = new Map<string, Set<string>>(local.map(agentId => [agentId, new Set<string>()]))
  const core = { liveAgents: () => local.map(agentId => ({ agentId, running: running.get(agentId)! })), touch: () => undefined } as unknown as LiveCore
  const exchange = createExchange({ hostId: own, records, queues, restorable: async agentId => local.includes(agentId), known: async agentId => local.includes(agentId), child: async agentId => agentId === K, label: async () => LAPTOP, hostLabel: async () => "laptop", changed: () => undefined })
  const address = (agentId: string, name: string | null, hostId = own, host = "laptop"): AgentAddress => ({ agentId, hostId, host, name })
  const far = address(randomUUID(), "far", beta, "beta")
  const named = new Map<string, AgentAddress>([["a", address(A, "a")], ["b", address(B, "b")], ["k", address(K, "k")]])
  const resolves: Array<[string, string]> = []
  const resolve = async (target: string, scope: "local" | "any"): Promise<AgentAddress> => {
    resolves.push([target, scope])
    if (target === "ghost") throw new RequestError("NOT_FOUND", "no agent is named ghost")
    if (target === "dup") throw new RequestError("INVALID", AMBIGUOUS)
    if (target === "far") { if (scope === "local") throw new RequestError("INVALID", "agent far is on beta, not on this host"); return far }
    const found = named.get(target) ?? [...named.values()].find(value => value.agentId === target)
    if (!found) throw new RequestError("NOT_FOUND", "agent " + target + " is not known on this host")
    return found
  }
  const attempts: MessageItem[] = []
  const state: { hop: number; attempt: Attempt } = { hop: 0, attempt: item => exchange.store(item, LAPTOP) }
  const outboxes = { read: async (agentId: string) => agentId === K ? { version: 1 } : null } as unknown as OutboxStore
  const commands: MessageCommands = createMessageCommands({ hostId: own, core, records, queues, exchange, outboxes, resolve, hopOf: async () => state.hop, attempt: (item, to) => { attempts.push(item); return state.attempt(item, to) }, ...options })
  const nothingSent = async (): Promise<void> => {
    assert.deepEqual(await records.sent.list(), [])
    assert.deepEqual(await queues.outbox.list(), [])
  }
  return { root, records, queues, exchange, commands, A, B, K, far, running, resolves, attempts, state, nothingSent, address }
}

test("a send writes the record and item, is accepted when the destination stores it, and returns the address", async t => {
  const w = await unit(t)
  let seen: { record: SentRecord | null; items: MessageItem[]; to: AgentAddress } | undefined
  w.state.attempt = async (item, to) => {
    seen = { record: await w.records.sent.get(item.key.messageId), items: await w.queues.outbox.list(), to }
    return w.exchange.store(item, LAPTOP)
  }
  const sent = await w.commands.send(w.A, "b", "hello")
  assert.deepEqual(sent, { state: "accepted", messageId: sent.messageId, to: w.address(w.B, "b") })
  assert.equal(seen!.record?.state, "sending")
  assert.deepEqual(seen!.record?.to, w.address(w.B, "b"))
  assert.equal(seen!.items.length, 1)
  const item = seen!.items[0]!
  assert.deepEqual(item.key, { senderHostId: own, senderAgentId: w.A, messageId: sent.messageId, kind: "request", n: 0 })
  assert.deepEqual([item.receiver, item.text, item.hop], [{ hostId: own, agentId: w.B }, "hello", 0])
  assert.deepEqual(seen!.to, w.address(w.B, "b"))
  assert.equal((await w.records.sent.get(sent.messageId))?.state, "accepted")
  assert.deepEqual(await w.queues.outbox.list(), [])
  assert.equal((await w.records.received.get(sent.messageId))?.receiverAgentId, w.B)
  assert.deepEqual((await w.queues.inbox.list(w.B)).map(entry => entry.item.key.messageId), [sent.messageId])
})

test("a send fails at once and leaves nothing behind on each local failure path", async t => {
  const w = await unit(t)
  const refused = async (caller: string, target: string, text: string, code: string, message: string): Promise<void> => {
    await assert.rejects(w.commands.send(caller, target, text), { code, message })
    await w.nothingSent()
  }
  await refused(randomUUID(), "b", "hi", "INVALID", OUTSIDE_AGENT)
  await w.records.setHost(value => { value.pool = true })
  await refused(w.A, "b", "hi", "INVALID", CHILDREN_REFUSED)
  await w.records.setHost(value => { value.pool = false })
  await refused(w.K, "b", "hi", "INVALID", CHILDREN_REFUSED)
  await refused(w.A, "b", " \n\t", "INVALID", EMPTY_TEXT)
  await refused(w.A, "b", "x".repeat(262145), "INVALID", TEXT_TOO_LARGE)
  await refused(w.A, "ghost", "hi", "NOT_FOUND", "no agent is named ghost")
  await refused(w.A, "dup", "hi", "INVALID", AMBIGUOUS)
  await refused(w.A, "a", "hi", "INVALID", SELF_MESSAGE)
  await refused(w.A, w.A, "hi", "INVALID", SELF_MESSAGE)
  await refused(w.A, "k", "hi", "INVALID", CHILDREN_REFUSED)
  w.state.hop = 9
  await refused(w.A, "b", "hi", "INVALID", HOP_LIMIT_REACHED)
  w.state.hop = 8
  await refused(w.A, "b", "\u0001".repeat(200000), "INVALID", ENCODED_TOO_LARGE)
  assert.deepEqual(w.attempts, [])
  const accepted = await w.commands.send(w.A, "b", "hi")
  assert.equal((await w.records.sent.get(accepted.messageId))?.hop, 8)
})

test("an unknown outcome returns pending and keeps the item, and a later send to the same target waits behind it without an attempt", async t => {
  const w = await unit(t)
  w.state.attempt = async () => "pending"
  const first = await w.commands.send(w.A, "b", "one")
  assert.deepEqual(first, { state: "pending", messageId: first.messageId, to: w.address(w.B, "b") })
  assert.equal((await w.records.sent.get(first.messageId))?.state, "sending")
  assert.equal(w.attempts.length, 1)
  const second = await w.commands.send(w.A, "b", "two")
  assert.equal(second.state, "pending")
  assert.equal(w.attempts.length, 1)
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key.messageId), [first.messageId, second.messageId])
  assert.equal((await w.records.sent.get(second.messageId))?.state, "sending")
  await w.exchange.moveLocal()
  assert.equal((await w.records.sent.get(first.messageId))?.state, "accepted")
  assert.equal((await w.records.sent.get(second.messageId))?.state, "accepted")
})

test("a send whose attempt outlasts the deadline answers pending, and the item settles when the attempt ends", async t => {
  const w = await unit(t, { deadlineMs: 50 })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  w.state.attempt = async item => { await gate; return w.exchange.store(item, LAPTOP) }
  const slow = await w.commands.send(w.A, "b", "slow")
  assert.equal(slow.state, "pending")
  assert.equal((await w.records.sent.get(slow.messageId))?.state, "sending")
  release()
  await until(async () => (await w.records.sent.get(slow.messageId))?.state === "accepted" ? true : undefined)
  assert.deepEqual(await w.queues.outbox.list(), [])

  let fail!: (error: unknown) => void
  w.state.attempt = () => new Promise((_resolve, reject) => { fail = reject })
  const lost = await w.commands.send(w.A, "b", "lost")
  assert.equal(lost.state, "pending")
  fail(new RequestError("UNAVAILABLE", unreachable("laptop")))
  await delay(20)
  assert.equal((await w.records.sent.get(lost.messageId))?.state, "sending")
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key.messageId), [lost.messageId])
  await w.exchange.moveLocal()
  assert.equal((await w.records.sent.get(lost.messageId))?.state, "accepted")

  let answer!: (result: StoreResult) => void
  w.state.attempt = () => new Promise(resolve => { answer = resolve })
  const late = await w.commands.send(w.A, "b", "late")
  assert.equal(late.state, "pending")
  answer({ state: "gone", reason: unknownAgent(w.B, "laptop") })
  const [notice] = await until(async () => { const entries = await w.queues.inbox.list(w.A); return entries.length ? entries : undefined })
  assert.deepEqual([notice!.item.key.messageId, notice!.item.status, notice!.item.final, notice!.item.text], [late.messageId, "failed", true, unknownAgent(w.B, "laptop")])
})

test("a send the sender closes while its first attempt is late drops the request instead of keeping it pending", async t => {
  const w = await unit(t, { deadlineMs: 50 })
  let fail!: (error: unknown) => void
  w.state.attempt = () => new Promise((_resolve, reject) => { fail = reject })
  const lost = await w.commands.send(w.A, "b", "lost")
  assert.equal(lost.state, "pending")
  assert.deepEqual(await w.commands.close(w.A, lost.messageId), { state: "closed", messageId: lost.messageId })
  assert.deepEqual((await w.queues.outbox.list()).map(item => item.key.kind), ["request", "close"])
  fail(new RequestError("UNAVAILABLE", unreachable("laptop")))
  await until(async () => (await w.queues.outbox.list()).every(item => item.key.kind !== "request") ? true : undefined)
  assert.equal(await w.records.sent.get(lost.messageId), null)
  await w.exchange.moveLocal()
  assert.deepEqual(await w.queues.outbox.list(), [])
  assert.deepEqual(await w.queues.inbox.list(w.B), [])
  assert.equal(await w.records.received.get(lost.messageId), null)
  assert.equal(await w.records.tombstones.has("received", lost.messageId), true)

  let answer!: (result: "pending") => void
  w.state.attempt = () => new Promise(resolve => { answer = resolve })
  const unknown = await w.commands.send(w.A, "b", "unknown")
  assert.equal(unknown.state, "pending")
  await w.commands.close(w.A, unknown.messageId)
  answer("pending")
  await until(async () => (await w.queues.outbox.list()).every(item => item.key.kind !== "request") ? true : undefined)
})

test("a send whose deadline passed before anything was written is refused as unavailable", async t => {
  const w = await unit(t, { deadlineMs: 20, ready: () => delay(60) })
  await assert.rejects(w.commands.send(w.A, "far", "hi"), { code: "UNAVAILABLE", message: unreachable("beta") })
  await w.nothingSent()
  assert.deepEqual(w.attempts, [])
})

test("a send to an agent on this host does not wait for readiness", async t => {
  const w = await unit(t, { ready: () => new Promise(() => undefined) })
  assert.equal((await w.commands.send(w.A, "b", "hi")).state, "accepted")
  assert.deepEqual(w.resolves, [["b", "local"]])
  const waiting = w.commands.send(w.A, "far", "hi")
  assert.equal(await Promise.race([waiting.then(() => "settled", () => "settled"), delay(50).then(() => "waiting")]), "waiting")
  assert.deepEqual(w.resolves, [["b", "local"], ["far", "local"]])
  assert.equal((await w.records.sent.list()).length, 1)
})

test("a reply whose text encodes past the item limit is refused and nothing is written", async t => {
  const w = await unit(t)
  const sent = await w.commands.send(w.A, "b", "question")
  await assert.rejects(w.commands.reply(w.B, shortId(sent.messageId), "\u0001".repeat(200000), false), { code: "INVALID", message: ENCODED_TOO_LARGE })
  assert.deepEqual(await w.queues.outbox.list(), [])
  const record = await w.records.received.get(sent.messageId)
  assert.deepEqual([record?.replies, record?.state], [0, "delivering"])
})

test("a refusal from the destination removes the record and the item", async t => {
  const w = await unit(t)
  w.state.attempt = async () => { throw new RequestError("BUSY", inboxFull(w.B, "laptop")) }
  await assert.rejects(w.commands.send(w.A, "b", "hi"), { code: "BUSY", message: inboxFull(w.B, "laptop") })
  await w.nothingSent()
  w.state.attempt = async () => ({ state: "gone", reason: unknownAgent(w.B, "laptop") })
  await assert.rejects(w.commands.send(w.A, "b", "hi"), { code: "NOT_FOUND", message: unknownAgent(w.B, "laptop") })
  await w.nothingSent()
  await w.exchange.flushed()
  assert.deepEqual(await w.queues.inbox.list(w.A), [])
  assert.equal(w.attempts.length, 2)
  assert.equal(await w.records.tombstones.has("sent", w.attempts[1]!.key.messageId), false)
})

test("reply checks the receiver, the prefix and the closing reason, and a final reply closes the message", async t => {
  const w = await unit(t)
  const sent = await w.commands.send(w.A, "b", "question"), id8 = shortId(sent.messageId)
  await assert.rejects(w.commands.reply(w.A, id8, "x", false), { code: "NOT_FOUND", message: notReceived(id8) })
  await assert.rejects(w.commands.reply(w.B, "0123abcd", "x", false), { code: "NOT_FOUND", message: notReceived("0123abcd") })
  const twin = (suffix: string, input: Partial<ReceivedRecord> = {}): ReceivedRecord => receivedRecord({ messageId: "9abc0123-0000-4000-8000-00000000000" + suffix, receiverAgentId: w.B, ...input })
  await w.records.received.put(twin("1"))
  await w.records.received.put(twin("2"))
  await assert.rejects(w.commands.reply(w.B, "9abc0123", "x", false), { code: "INVALID", message: ambiguousRef("9abc0123") })
  for (const [suffix, reason, message] of [["3", "closed", SENDER_CLOSED], ["4", "gone", senderGone("1bcd0123-0000-4000-8000-000000000004")], ["5", "removed", senderGone("1bcd0123-0000-4000-8000-000000000005")], ["6", "replied", alreadyClosed("1bcd0123-0000-4000-8000-000000000006")]] as const) {
    await w.records.received.put(receivedRecord({ messageId: "1bcd0123-0000-4000-8000-00000000000" + suffix, receiverAgentId: w.B, state: "closed", closedReason: reason }))
    await assert.rejects(w.commands.reply(w.B, "1bcd0123-0000-4000-8000-00000000000" + suffix, "x", false), { code: "INVALID", message })
  }
  await assert.rejects(w.commands.reply(w.B, id8, "  ", false), { code: "INVALID", message: EMPTY_TEXT })
  const handling = randomUUID()
  await w.records.received.update(sent.messageId, value => { value.state = "working"; value.handling = handling })
  w.running.get(w.B)!.add(handling)
  assert.deepEqual(await w.commands.reply(w.B, id8, "partial", false), { state: "replied", messageId: sent.messageId, reply: 1, final: false })
  let record = await w.records.received.get(sent.messageId)
  assert.deepEqual([record?.repliedInTurn, record?.replies, record?.state], [true, 1, "working"])
  w.running.get(w.B)!.clear()
  await w.records.received.update(sent.messageId, value => { value.repliedInTurn = false; value.state = "open" })
  assert.deepEqual(await w.commands.reply(w.B, sent.messageId, "done", true), { state: "replied", messageId: sent.messageId, reply: 2, final: true })
  record = await w.records.received.get(sent.messageId)
  assert.deepEqual([record?.repliedInTurn, record?.replies, record?.state, record?.closedReason], [false, 2, "closed", "replied"])
  assert.equal(await w.records.tombstones.has("received", sent.messageId), true)
  assert.deepEqual((await w.queues.outbox.list()).map(item => [item.key.kind, item.key.n, item.final, item.text]), [["reply", 1, false, "partial"], ["reply", 2, true, "done"]])
  await assert.rejects(w.commands.reply(w.B, id8, "again", false), { code: "INVALID", message: alreadyClosed(sent.messageId) })
  await w.exchange.moveLocal()
  const sentRecordAfter = await w.records.sent.get(sent.messageId)
  assert.deepEqual([sentRecordAfter?.state, sentRecordAfter?.outcome, sentRecordAfter?.replies], ["closed", "replied", 2])
})

test("close by the sender withdraws a pending request, queues a close, drops its undelivered replies and refuses the receiver", async t => {
  const w = await unit(t)
  const open = await w.commands.send(w.A, "b", "open")
  const reply = replyItem({ messageId: open.messageId, sender: { hostId: own, agentId: w.A }, receiver: { hostId: own, agentId: w.B }, text: "early" })
  assert.deepEqual(await w.exchange.store(reply, LAPTOP), { state: "stored", reason: null })
  assert.equal((await w.queues.inbox.list(w.A)).length, 1)
  await assert.rejects(w.commands.close(w.B, shortId(open.messageId)), { code: "INVALID", message: ONLY_SENDER_CLOSES })
  await assert.rejects(w.commands.close(w.A, "0123abcd"), { code: "NOT_FOUND", message: notSent("0123abcd") })
  assert.deepEqual(await w.commands.close(w.A, shortId(open.messageId)), { state: "closed", messageId: open.messageId })
  assert.deepEqual(await w.queues.inbox.list(w.A), [])
  assert.equal(await w.records.sent.get(open.messageId), null)
  assert.equal(await w.records.tombstones.has("sent", open.messageId), true)
  assert.deepEqual((await w.queues.outbox.list()).map(item => [item.key.messageId, item.key.kind, item.text, item.receiver.agentId]), [[open.messageId, "close", SENDER_CLOSED, w.B]])
  await w.exchange.moveLocal()
  const received = await w.records.received.get(open.messageId)
  assert.deepEqual([received?.state, received?.closedReason], ["closed", "closed"])
  await assert.rejects(w.commands.reply(w.B, shortId(open.messageId), "late", false), { code: "INVALID", message: SENDER_CLOSED })

  w.state.attempt = async () => "pending"
  const pending = await w.commands.send(w.A, "b", "pending")
  assert.deepEqual(await w.commands.close(w.A, pending.messageId), { state: "closed", messageId: pending.messageId })
  assert.deepEqual((await w.queues.outbox.list()).map(item => [item.key.messageId, item.key.kind]), [[pending.messageId, "close"]])
  assert.equal(await w.records.sent.get(pending.messageId), null)

  const done = sentRecord({ senderAgentId: w.A, to: w.address(w.B, "b"), state: "closed", outcome: "replied" })
  await w.records.sent.put(done)
  assert.deepEqual(await w.commands.close(w.A, done.messageId), { state: "closed", messageId: done.messageId })
  assert.deepEqual(await w.records.sent.get(done.messageId), done)
})

test("list shows the caller's sent and received rows with their states", async t => {
  const waiting = new Set<string>()
  const w = await unit(t, { waiting: async messageId => waiting.has(messageId) })
  const to = w.address(w.B, "b"), sent = (input: Partial<SentRecord>) => sentRecord({ senderAgentId: w.A, to, state: "accepted", ...input })
  const sentRows: Array<[SentRecord, string]> = [
    [sent({ state: "closed", outcome: "failed" }), "failed"], [sent({ state: "closed", outcome: "expired" }), "failed"], [sent({ state: "closed", outcome: "replied" }), "closed"],
    [sent({ approvalAt: "2026-12-11T00:01:00.000Z", replies: 1 }), "waiting for approval"], [sent({ replies: 2 }), "replied"], [sent({ state: "sending" }), "delivering"], [sent({}), "working"],
  ]
  const from = { name: "scout", host: "beta" }, sender = { hostId: beta, agentId: randomUUID() }
  const received = (input: Partial<ReceivedRecord>) => receivedRecord({ receiverAgentId: w.A, sender, from, ...input })
  const flagged = received({ state: "working" })
  waiting.add(flagged.messageId)
  const receivedRows: Array<[ReceivedRecord, string]> = [
    [received({ state: "delivering" }), "delivering"], [flagged, "waiting for approval"], [received({ state: "working" }), "working"], [received({ state: "awaiting" }), "working"],
    [received({ state: "open", replies: 1 }), "replied"], [received({ state: "open" }), "working"],
  ]
  for (const [record] of sentRows) await w.records.sent.put(record)
  for (const [record] of receivedRows) await w.records.received.put(record)
  await w.records.received.put(received({ state: "closed", closedReason: "replied" }))
  await w.records.sent.put(sentRecord({ senderAgentId: w.B }))
  await w.records.received.put(receivedRecord({ receiverAgentId: w.B }))
  const listed = await w.commands.list(w.A)
  assert.equal(listed.state, "messages")
  const byId = new Map(listed.messages.map(row => [row.messageId, row]))
  assert.equal(listed.messages.length, sentRows.length + receivedRows.length)
  for (const [record, state] of sentRows) assert.deepEqual(byId.get(record.messageId), { messageId: record.messageId, direction: "sent", other: to, state, replies: record.replies, createdAt: record.createdAt, activityAt: record.activityAt })
  for (const [record, state] of receivedRows) assert.deepEqual(byId.get(record.messageId), { messageId: record.messageId, direction: "received", other: { agentId: sender.agentId, hostId: beta, host: "beta", name: "scout" }, state, replies: record.replies, createdAt: record.createdAt, activityAt: record.activityAt })
})