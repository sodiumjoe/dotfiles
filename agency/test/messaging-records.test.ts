import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RETAIN_MS } from "../src/messaging/model.js"
import { createRecords, markForgotten, type ReceivedRecord, type SentRecord } from "../src/messaging/records.js"

const HOST = "a".repeat(64)
const root = () => mkdtemp(join(tmpdir(), "agency-records-"))
const at = (ms: number) => new Date(ms).toISOString()
function sent(extra: Partial<SentRecord> = {}): SentRecord {
  return { version: 1, messageId: randomUUID(), senderAgentId: randomUUID(), to: { agentId: randomUUID(), hostId: HOST, host: "laptop", name: null }, hop: 0, state: "sending", outcome: null, replies: 0, notices: 0, approvalAt: null, createdAt: at(1000), activityAt: at(1000), ...extra }
}
function received(extra: Partial<ReceivedRecord> = {}): ReceivedRecord {
  return { version: 1, messageId: randomUUID(), receiverAgentId: randomUUID(), sender: { hostId: HOST, agentId: randomUUID() }, from: { name: null, host: "laptop" }, hop: 0, state: "open", handling: null, repliedInTurn: false, replies: 0, attributed: [], notices: 0, createdAt: at(1000), activityAt: at(1000), closedReason: null, ...extra }
}

test("sent and received records survive a new store and update in place", async () => {
  const dir = await root(), records = createRecords(dir)
  const out = sent(), inbound = received()
  await records.sent.put(out)
  await records.received.put(inbound)
  const again = createRecords(dir)
  assert.deepEqual(await again.sent.get(out.messageId), out)
  assert.deepEqual(await again.received.get(inbound.messageId), inbound)
  const changed = await again.sent.update(out.messageId, value => { value.state = "accepted" })
  assert.equal(changed?.state, "accepted")
  assert.equal((await createRecords(dir).sent.get(out.messageId))?.state, "accepted")
  assert.equal(await again.sent.update(randomUUID(), () => undefined), null)
  await again.sent.remove(out.messageId)
  assert.equal(await again.sent.get(out.messageId), null)
  assert.deepEqual(await again.received.list(), [inbound])
})

test("a hand-edited record file is skipped by list", async () => {
  const dir = await root(), records = createRecords(dir)
  const good = received()
  await records.received.put(good)
  await writeFile(join(dir, "messages", "received", `${randomUUID()}.json`), JSON.stringify({ version: 1, junk: true }))
  await writeFile(join(dir, "messages", "received", `${randomUUID()}.json`), "{not json")
  assert.deepEqual(await createRecords(dir).received.list(), [good])
})

test("the two tombstone sides are independent", async () => {
  const dir = await root(), records = createRecords(dir), id = randomUUID()
  await records.tombstones.add("received", id)
  assert.equal(await records.tombstones.has("received", id), true)
  assert.equal(await records.tombstones.has("sent", id), false)
  assert.equal(await createRecords(dir).tombstones.has("received", id), true)
})

test("tombstones and closed received records are pruned after 30 days, open ones are kept", async () => {
  const dir = await root()
  let clock = 1_000_000
  const records = createRecords(dir, () => clock)
  const closed = received({ state: "closed", closedReason: "replied", activityAt: at(clock) })
  const open = received({ activityAt: at(clock) })
  const id = randomUUID()
  await records.received.put(closed)
  await records.received.put(open)
  await records.tombstones.add("sent", id)
  clock += RETAIN_MS - 1
  await records.prune()
  assert.equal(await records.tombstones.has("sent", id), true)
  assert.equal((await records.received.list()).length, 2)
  clock += 2
  await records.prune()
  assert.equal(await records.tombstones.has("sent", id), false)
  assert.deepEqual(await records.received.list(), [open])
})

test("host state defaults, persists and keeps removals for 30 days", async () => {
  const dir = await root()
  let clock = 5_000_000
  const records = createRecords(dir, () => clock)
  assert.deepEqual(await records.host(), { version: 1, hubHostId: null, pool: null, removed: {}, at: null })
  await records.setHost(value => { value.hubHostId = HOST; value.pool = false; value.removed["b".repeat(64)] = at(clock) })
  assert.deepEqual((await createRecords(dir).host()).removed, { ["b".repeat(64)]: at(clock) })
  assert.equal((await createRecords(dir).host()).hubHostId, HOST)
  clock += RETAIN_MS - 1
  await records.prune()
  assert.equal(Object.keys((await records.host()).removed).length, 1)
  clock += 2
  await records.prune()
  const host = await records.host()
  assert.deepEqual(host.removed, {})
  assert.equal(host.hubHostId, HOST)
})

test("markForgotten keeps each agent once and clearForgotten removes the handled ones", async () => {
  const dir = await root(), a = randomUUID(), b = randomUUID()
  await markForgotten(dir, a)
  await markForgotten(dir, b)
  await markForgotten(dir, a)
  const records = createRecords(dir)
  assert.deepEqual(await records.forgotten(), [a, b].sort())
  await records.clearForgotten([a])
  assert.deepEqual(await createRecords(dir).forgotten(), [b])
})

test("a mark made while another agent is being cleared is kept", async () => {
  const dir = await root(), a = randomUUID(), b = randomUUID()
  await markForgotten(dir, a)
  const records = createRecords(dir)
  const listed = await records.forgotten()
  await markForgotten(dir, b)
  await records.clearForgotten(listed)
  assert.deepEqual(await createRecords(dir).forgotten(), [b])
})

test("marking forgotten leaves a running store's temporary files alone", async () => {
  const dir = await root(), base = join(dir, "messages")
  await mkdir(base, { recursive: true })
  await writeFile(join(base, ".host.x.tmp"), "{}")
  await markForgotten(dir, randomUUID())
  assert.ok((await readdir(base)).includes(".host.x.tmp"))
})