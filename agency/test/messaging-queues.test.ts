import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RETAIN_MS, messageSubmissionId, type ItemKind, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"

const SENDER_HOST = "a".repeat(64), RECEIVER_HOST = "b".repeat(64)
const FROM = { name: "hubble", host: "laptop" }
const root = () => mkdtemp(join(tmpdir(), "agency-queues-"))
function item(kind: ItemKind = "request", extra: Partial<MessageItem> = {}, messageId = randomUUID(), n = kind === "reply" || kind === "approval" ? 1 : 0): Omit<MessageItem, "seq" | "createdAt"> {
  return { key: { senderHostId: SENDER_HOST, senderAgentId: randomUUID(), messageId, kind, n }, receiver: { hostId: RECEIVER_HOST, agentId: randomUUID() }, hop: 0, nonce: "7f3e9a1c", text: "hello", final: false, status: "reply", stopReason: null, dropped: 0, count: 0, ...extra }
}
const stored = (value: Omit<MessageItem, "seq" | "createdAt">): MessageItem => ({ ...value, seq: 1, createdAt: "2026-12-11T00:00:00.000Z" })

test("outbox items are numbered in order, survive a new store, and a repeated key is stored once", async () => {
  const dir = await root(), queues = createQueues(dir)
  const first = await queues.outbox.add(item()), second = await queues.outbox.add(item())
  assert.deepEqual([first.seq, second.seq], [1, 2])
  const again = await queues.outbox.add({ ...item(), key: first.key })
  assert.deepEqual(again, first)
  assert.deepEqual((await createQueues(dir).outbox.list()).map(value => value.seq), [1, 2])
  const names = await readdir(join(dir, "messages", "outbox"))
  assert.equal(names.length, 2)
  assert.ok(names.every(name => /^[0-9a-f]{32}\.json$/.test(name)))
  await queues.outbox.remove([first.key])
  assert.deepEqual((await queues.outbox.list()).map(value => value.key), [second.key])
  const third = await queues.outbox.add(item())
  assert.equal(third.seq, 3)
})

test("an outbox past 20 undelivered replies for one message drops the oldest and counts them on the newest", async () => {
  const queues = createQueues(await root()), messageId = randomUUID(), senderAgentId = randomUUID()
  const reply = (n: number, final = false) => { const value = item("reply", { final }, messageId, n); return { ...value, key: { ...value.key, senderAgentId } } }
  const final = await queues.outbox.add(reply(1, true))
  let last = final
  for (let n = 2; n <= 23; n++) last = await queues.outbox.add(reply(n))
  const list = await queues.outbox.list()
  assert.equal(list.length, 21)
  assert.ok(list.some(value => value.key.n === 1 && value.final))
  assert.equal(list.filter(value => !value.final).length, 20)
  assert.equal(last.key.n, 23)
  assert.equal(last.dropped, 2)
  assert.deepEqual(list.filter(value => !value.final).map(value => value.key.n), Array.from({ length: 20 }, (_, index) => index + 4))
  const other = await queues.outbox.add(item("reply"))
  assert.equal(other.dropped, 0)
  assert.equal((await queues.outbox.list()).length, 22)
})

test("inbox entries keep arrival order per agent, carry their submission ID, and count requests", async () => {
  const dir = await root(), queues = createQueues(dir), a = randomUUID(), b = randomUUID()
  const one = stored(item()), two = stored(item("reply")), three = stored(item())
  const first = await queues.inbox.add(a, one, FROM)
  await queues.inbox.add(b, three, FROM)
  const second = await queues.inbox.add(a, two, FROM)
  assert.deepEqual([first.arrived, second.arrived], [1, 3])
  assert.equal(first.state, "waiting")
  assert.equal(first.generation, null)
  assert.equal(first.submissionId, messageSubmissionId(one.key))
  assert.deepEqual(await queues.inbox.add(a, one, FROM), first)
  const fresh = createQueues(dir)
  assert.deepEqual((await fresh.inbox.list(a)).map(entry => entry.item.key), [one.key, two.key])
  assert.deepEqual((await fresh.inbox.agents()).sort(), [a, b].sort())
  assert.equal(await fresh.inbox.requests(a), 1)
  assert.equal(await fresh.inbox.requests(randomUUID()), 0)
  const updated = await fresh.inbox.update(a, one.key, entry => { entry.state = "submitting"; entry.generation = "g1" })
  assert.equal(updated?.state, "submitting")
  assert.equal((await createQueues(dir).inbox.list(a))[0]?.generation, "g1")
  assert.equal(await fresh.inbox.update(a, stored(item()).key, () => undefined), null)
  await fresh.inbox.remove(a, [one.key])
  assert.deepEqual((await fresh.inbox.list(a)).map(entry => entry.item.key), [two.key])
  await fresh.inbox.remove(a, [two.key])
  assert.deepEqual(await fresh.inbox.agents(), [b])
})

test("an inbox past 20 waiting replies for one message drops the oldest and counts them on the newest", async () => {
  const queues = createQueues(await root()), agent = randomUUID(), messageId = randomUUID(), senderAgentId = randomUUID()
  let last
  for (let n = 1; n <= 22; n++) {
    const value = item("reply", {}, messageId, n)
    last = await queues.inbox.add(agent, stored({ ...value, key: { ...value.key, senderAgentId } }), FROM)
  }
  const entries = await queues.inbox.list(agent)
  assert.equal(entries.length, 20)
  assert.equal(last?.item.dropped, 2)
  assert.deepEqual(entries.map(entry => entry.item.key.n), Array.from({ length: 20 }, (_, index) => index + 3))
})

test("dropMessage removes only that agent's waiting entries of that message, and dropAgent empties one agent", async () => {
  const queues = createQueues(await root()), a = randomUUID(), b = randomUUID(), messageId = randomUUID()
  const request = stored(item("request", {}, messageId)), reply = stored(item("reply", {}, messageId)), held = stored(item("reply", {}, messageId, 2)), unrelated = stored(item())
  for (const value of [request, reply, held, unrelated]) await queues.inbox.add(a, value, FROM)
  const other = await queues.inbox.add(b, stored(item("reply", {}, messageId, 3)), FROM)
  await queues.inbox.update(a, held.key, entry => { entry.state = "submitting" })
  const dropped = await queues.inbox.dropMessage(messageId, a)
  assert.deepEqual(dropped.map(entry => entry.item.key), [request.key, reply.key])
  assert.deepEqual((await queues.inbox.list(a)).map(entry => entry.item.key), [held.key, unrelated.key])
  assert.deepEqual((await queues.inbox.list(b)).map(entry => entry.item.key), [other.item.key])
  const all = await queues.inbox.dropAgent(a)
  assert.deepEqual(all.map(entry => entry.item.key), [held.key, unrelated.key])
  assert.deepEqual(await queues.inbox.list(a), [])
  assert.deepEqual(await queues.inbox.agents(), [b])
  assert.deepEqual(await queues.inbox.dropAgent(a), [])
})

test("seen keys are remembered per source host, forgotten on confirm, dropped with the host and pruned after 30 days", async () => {
  const dir = await root()
  let clock = 1_000_000
  const queues = createQueues(dir, () => clock), one = stored(item()).key, two = stored(item()).key
  const other = "c".repeat(64)
  await queues.seen.add(SENDER_HOST, one)
  await queues.seen.add(SENDER_HOST, one)
  assert.equal(await queues.seen.has(SENDER_HOST, one), true)
  assert.equal(await queues.seen.has(other, one), false)
  assert.equal(await createQueues(dir).seen.has(SENDER_HOST, one), true)
  clock += RETAIN_MS - 1000
  await queues.seen.add(SENDER_HOST, two)
  await queues.seen.add(other, one)
  clock += 2000
  await queues.seen.prune()
  assert.equal(await queues.seen.has(SENDER_HOST, one), false)
  assert.equal(await queues.seen.has(SENDER_HOST, two), true)
  await queues.seen.forget(SENDER_HOST, [two])
  assert.equal(await queues.seen.has(SENDER_HOST, two), false)
  assert.deepEqual(await readdir(join(dir, "messages", "seen")), [`${other}.json`])
  await queues.seen.drop(other)
  assert.equal(await queues.seen.has(other, one), false)
  assert.deepEqual(await readdir(join(dir, "messages", "seen")), [])
})

test("empty is true only with no outbox items and no inbox entries", async () => {
  const queues = createQueues(await root()), agent = randomUUID()
  assert.equal(await queues.empty(), true)
  const out = await queues.outbox.add(item())
  assert.equal(await queues.empty(), false)
  await queues.outbox.remove([out.key])
  assert.equal(await queues.empty(), true)
  const entry = await queues.inbox.add(agent, stored(item()), FROM)
  assert.equal(await queues.empty(), false)
  await queues.inbox.remove(agent, [entry.item.key])
  assert.equal(await queues.empty(), true)
  await queues.flushed()
})