import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureBridgeSpawner } from "./fixtures/fixture-bridge.js"
import { delay, until } from "./control-support.js"
import { liveHandlerFixture } from "./live-support.js"
import { beta, own, receivedRecord, requestItem } from "./messaging-support.js"
import { connectBridge } from "../src/bridge/ssh.js"
import { unwrapReply } from "../src/delegation/reply.js"
import type { LiveCore } from "../src/live/core.js"
import type { LiveAgent } from "../src/live/state.js"
import { createExchange } from "../src/messaging/exchange.js"
import { createHandling } from "../src/messaging/handling.js"
import { HOP_LIMIT_REACHED, cutReply, shortId, type FromLabel, type MessageItem } from "../src/messaging/model.js"
import { createQueues } from "../src/messaging/queues.js"
import { createRecords } from "../src/messaging/records.js"

const SCOUT: FromLabel = { name: "scout", host: "beta" }
const NOTE = "(the receiver was also prompted from an editor during this turn)"
const initialize = { protocolVersion: 1, clientCapabilities: {} }
type Fixture = Awaited<ReturnType<typeof liveHandlerFixture>>
type Turn = { role: string; text: string }

async function bridge(t: TestContext, f: Fixture) {
  const record = await f.handler(), hostId = f.paths.hostKey, spawnBridge = await fixtureBridgeSpawner()
  const transport = await connectBridge({ hostId, hostname: "fixture" }, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"], processFactory: () => spawnBridge(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-remote.js", import.meta.url)), JSON.stringify({ root: f.paths.runtimeRoot, hostId, handlerGeneration: record.generation })], { stdio: ["pipe", "pipe", "pipe"] }) })
  t.after(() => transport.close())
  return (item: MessageItem) => transport.request("live-request", { op: "message-store", item, from: SCOUT }, { timeoutMs: 10000 }).then(unwrapReply)
}

async function pair(t: TestContext) {
  const f = await liveHandlerFixture(t)
  const start = async (): Promise<string> => {
    const agent = await f.start()
    await f.prompt(agent.agentId, "hello")
    return agent.agentId
  }
  const A = await start(), B = await start()
  const records = () => createRecords(f.paths.persistentRoot), queues = () => createQueues(f.paths.persistentRoot)
  const send = async (from: string, to: string, text: string): Promise<string> => {
    const result = await f.request({ op: "send", callerAgentId: from, target: to, text }) as { state: string; messageId: string }
    assert.equal(result.state, "accepted")
    return result.messageId
  }
  const prompts = async (agentId: string, messageId: string): Promise<string[]> => ((await f.transcript(agentId)) as { turns: Turn[] }).turns.filter(turn => turn.role === "user" && turn.text.startsWith(`[Agency message ${shortId(messageId)} `)).map(turn => turn.text)
  const replyTo = (agentId: string, messageId: string, head: string): Promise<string> => until(async () => (await prompts(agentId, messageId)).find(text => text.startsWith(`[Agency message ${shortId(messageId)} · ${head} ·`)), 30000)
  const body = (prompt: string): string => /\n<<<agency-message ([0-9a-f]{8})>>>\n([\s\S]*)\n<<<end agency-message \1>>>$/.exec(prompt)?.[2] ?? assert.fail("no message body in " + prompt)
  const providerPrompts = async (): Promise<string[]> => (await f.providerRequests()).filter(frame => frame.method === "session/prompt").map(frame => JSON.stringify(frame.params?.prompt))
  const reached = (messageId: string): Promise<true> => until(async () => (await providerPrompts()).some(text => text.includes(`[Agency message ${shortId(messageId)} `)) ? true : undefined, 15000)
  const idle = (agentId: string) => until(async () => (await f.agents()).find(row => row.agentId === agentId)?.live?.activity === "idle" ? true : undefined, 15000)
  const drained = () => until(async () => {
    const q = queues()
    if ((await q.outbox.list()).length > 0) return undefined
    for (const agentId of await q.inbox.agents()) if ((await q.inbox.list(agentId)).length > 0) return undefined
    for (const row of await f.agents()) if (row.live && row.live.activity !== "idle") return undefined
    return true
  }, 30000)
  const unrelease = () => rm(join(f.root, "release-prompt"), { force: true })
  return { f, A, B, start, records, queues, send, prompts, replyTo, body, providerPrompts, reached, idle, drained, unrelease }
}

test("the handling turn's final message comes back as the final reply and closes the message", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "hello")
  const reply = await w.replyTo(w.A, M, "final reply 1")
  assert.equal(w.body(reply), "answer:hello")
  assert.match(reply, new RegExp(`^\\[Agency message ${shortId(M)} · final reply 1 · from ${shortId(w.B)} · [^\\]]+\\]\\n`))
  await w.drained()
  const records = w.records()
  await until(async () => await records.sent.get(M) === null ? true : undefined, 15000)
  assert.equal((await records.received.get(M))?.state, "closed")
  assert.equal((await records.received.get(M))?.closedReason, "replied")
  assert.equal(await records.tombstones.has("sent", M), true)
  assert.equal(await records.tombstones.has("received", M), true)
  await w.f.verifyZeroSurvivors()
})

test("a receiver that replied during its handling turn sends no automatic reply, and the message stays open until a final reply", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "held")
  await w.reached(M)
  await until(async () => (await w.records().received.get(M))?.state === "working" ? true : undefined, 15000)
  assert.deepEqual(await w.f.request({ op: "reply", callerAgentId: w.B, messageId: M.slice(0, 8), text: "partial", final: false }), { state: "replied", messageId: M, reply: 1, final: false })
  assert.equal(w.body(await w.replyTo(w.A, M, "reply 1")), "partial")
  await w.f.releasePrompts()
  await w.idle(w.B)
  await w.drained()
  await delay(300)
  await w.drained()
  assert.equal((await w.prompts(w.A, M)).length, 1)
  assert.equal((await w.records().received.get(M))?.state, "open")
  const listed = await w.f.request({ op: "messages", callerAgentId: w.B }) as { messages: Array<{ messageId: string; state: string; replies: number }> }
  assert.deepEqual(listed.messages.filter(row => row.messageId === M).map(row => [row.state, row.replies]), [["replied", 1]])
  await w.f.request({ op: "reply", callerAgentId: w.B, messageId: M, text: "done", final: true })
  assert.equal(w.body(await w.replyTo(w.A, M, "final reply 2")), "done")
  assert.equal((await w.prompts(w.A, M)).length, 2)
  await w.f.verifyZeroSurvivors()
})

test("a cancelled handling turn sends nothing, holds the next request, and the next editor turn becomes the handling turn", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "held")
  await w.reached(M)
  await until(async () => (await w.records().received.get(M))?.state === "working" ? true : undefined, 15000)
  await w.f.cancel(w.B)
  await until(async () => (await w.records().received.get(M))?.state === "awaiting" ? true : undefined, 15000)
  assert.equal((await w.records().received.get(M))?.handling, null)
  const C = await w.start()
  const N = await w.send(C, w.B, "hello")
  await delay(500)
  assert.deepEqual((await w.queues().inbox.list(w.B)).map(entry => [entry.item.key.messageId, entry.state]), [[N, "waiting"]])
  assert.equal((await w.providerPrompts()).some(text => text.includes(shortId(N))), false)
  assert.deepEqual(await w.prompts(w.A, M), [])
  const editor = await w.f.connect()
  await editor.request("initialize", initialize)
  const sessionId = "agency:" + w.B
  await editor.request("session/load", { sessionId, cwd: w.f.workspace, mcpServers: [] })
  assert.equal((await editor.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "retry" }] })).stopReason, "end_turn")
  assert.equal(w.body(await w.replyTo(w.A, M, "final reply 1")), "answer:retry")
  await w.reached(N)
  const order = await w.providerPrompts()
  const retry = order.findIndex(text => text === JSON.stringify([{ type: "text", text: "retry" }])), next = order.findIndex(text => text.includes(shortId(N)))
  assert.ok(retry >= 0 && next > retry)
  assert.equal(w.body(await w.replyTo(C, N, "final reply 1")), "answer:hello")
  assert.equal((await w.prompts(w.A, M)).length, 1)
  await w.f.verifyZeroSurvivors()
})

test("a failed handling turn closes with a failed reply, and a Handler stop during it closes as interrupted", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "provider-busy")
  const failed = await w.replyTo(w.A, M, "final failed")
  assert.ok(w.body(failed).startsWith("the receiver's turn failed: "))
  assert.equal((await w.records().received.get(M))?.closedReason, "failed")
  await w.drained()
  const N = await w.send(w.A, w.B, "held")
  await w.reached(N)
  await until(async () => (await w.records().received.get(N))?.state === "working" ? true : undefined, 15000)
  await w.f.stopHandler()
  await w.f.restart()
  assert.equal(w.body(await w.replyTo(w.A, N, "final interrupted")), "the receiver's Handler closed during its turn")
  await w.drained()
  await delay(300)
  await w.drained()
  assert.equal((await w.prompts(w.A, N)).length, 1)
  assert.equal((await w.records().received.get(N))?.closedReason, "interrupted")
  await w.f.verifyZeroSurvivors()
})

test("a token limit sends the partial text with the stop reason in the label", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "max-tokens")
  const reply = await w.replyTo(w.A, M, "final reply 1 · max_tokens")
  assert.equal(w.body(reply), "answer:max-tokens")
  await w.f.verifyZeroSurvivors()
})

test("an editor prompt during the handling turn ends the reply text there and notes it", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "partial-held")
  await w.reached(M)
  await until(async () => ((await w.f.excerpt(w.B, 8)) as { turns: Turn[] }).turns.some(turn => turn.role === "agent" && turn.text.includes("partial:")) ? true : undefined, 15000)
  const editor = await w.f.connect()
  await editor.request("initialize", initialize)
  const sessionId = "agency:" + w.B
  await editor.request("session/load", { sessionId, cwd: w.f.workspace, mcpServers: [] })
  assert.equal((await editor.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "echo" }] })).stopReason, "end_turn")
  await w.f.releasePrompts()
  assert.equal(w.body(await w.replyTo(w.A, M, "final reply 1")), "partial:\n\n" + NOTE)
  await w.f.verifyZeroSurvivors()
})

test("the editor-prompt note survives a reply cut at its length limit", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "long-held")
  await w.reached(M)
  await until(async () => ((await w.f.excerpt(w.B, 8)) as { turns: Turn[] }).turns.some(turn => turn.role === "agent" && turn.text.includes("LLLL")) ? true : undefined, 15000)
  const editor = await w.f.connect()
  await editor.request("initialize", initialize)
  const sessionId = "agency:" + w.B
  await editor.request("session/load", { sessionId, cwd: w.f.workspace, mcpServers: [] })
  assert.equal((await editor.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "echo" }] })).stopReason, "end_turn")
  await w.f.releasePrompts()
  const head = `[Agency message ${shortId(M)} · final reply 1 ·`
  const reply = await until(async () => (await w.f.providerRequests()).filter(frame => frame.method === "session/prompt").map(frame => (frame.params?.prompt as Array<{ text?: string }>).map(part => part.text ?? "").join("\n")).find(text => text.startsWith(head)), 30000)
  assert.equal(w.body(reply), cutReply("L".repeat(70000)) + "\n\n" + NOTE)
  await w.f.verifyZeroSurvivors()
})

test("agy restart immediately after a handling turn ends delivers the reply exactly once", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const M = await w.send(w.A, w.B, "hello")
  await w.reached(M)
  await w.idle(w.B)
  await until(async () => (await w.f.handoff()).ok ? true : undefined, 30000)
  await w.f.restart()
  await w.f.settledHandoff()
  assert.equal(w.body(await w.replyTo(w.A, M, "final reply 1")), "answer:hello")
  await w.drained()
  await delay(300)
  await w.drained()
  const prompts = await w.prompts(w.A, M)
  assert.equal(prompts.filter(text => text.includes(" · final reply 1 · ")).length, 1)
  assert.equal(prompts.filter(text => text.includes("interrupted")).length, 0)
  await w.f.verifyZeroSurvivors()
})

test("a send from a handling turn carries the next hop, and the ninth hop is refused", { timeout: 120000 }, async t => {
  const w = await pair(t)
  const store = await bridge(t, w.f)
  const first = requestItem({ sender: { hostId: beta }, receiver: { hostId: w.f.paths.hostKey, agentId: w.B }, hop: 7, text: "held" })
  assert.deepEqual(await store(first), { state: "stored", reason: null })
  await w.reached(first.key.messageId)
  await until(async () => (await w.records().received.get(first.key.messageId))?.state === "working" ? true : undefined, 15000)
  const sent = await w.send(w.B, w.A, "hello")
  assert.equal((await w.records().sent.get(sent))?.hop, 8)
  await w.f.releasePrompts()
  await until(async () => (await w.records().received.get(first.key.messageId))?.state === "closed" ? true : undefined, 15000)
  await w.idle(w.B)
  await w.unrelease()
  const second = requestItem({ sender: { hostId: beta }, receiver: { hostId: w.f.paths.hostKey, agentId: w.B }, hop: 8, text: "held" })
  assert.deepEqual(await store(second), { state: "stored", reason: null })
  await w.reached(second.key.messageId)
  await until(async () => (await w.records().received.get(second.key.messageId))?.state === "working" ? true : undefined, 15000)
  assert.deepEqual(await w.f.failure(w.f.request({ op: "send", callerAgentId: w.B, target: w.A, text: "again" })), { code: "INVALID", message: HOP_LIMIT_REACHED })
  await w.f.verifyZeroSurvivors()
})

test("hopOf counts from the message or reply the agent's latest running turn handles", async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-handling-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const records = createRecords(root), queues = createQueues(root)
  const agentId = randomUUID(), running = new Set<string>()
  const core = { liveAgents: () => [{ agentId, running }] as unknown as LiveAgent[], touch: () => undefined } as unknown as LiveCore
  const exchange = createExchange({ hostId: own, records, queues, restorable: async () => true, known: async () => true, child: async () => false, label: async () => SCOUT, hostLabel: async () => "laptop", changed: () => undefined })
  const handling = createHandling({ core, records, exchange })
  assert.equal(await handling.hopOf(agentId), 0)
  const reply = { item: { ...requestItem({ hop: 3 }), key: { ...requestItem().key, kind: "reply" as const, n: 1 } }, from: SCOUT, arrived: 1, at: "", state: "submitting" as const, submissionId: randomUUID(), generation: null }
  handling.expect(agentId, reply.submissionId, reply)
  running.add(reply.submissionId)
  assert.equal(await handling.hopOf(agentId), 4)
  const editor = randomUUID()
  await records.received.put(receivedRecord({ receiverAgentId: agentId, hop: 5, state: "working", handling: editor }))
  running.add(editor)
  assert.equal(await handling.hopOf(agentId), 6)
  running.add(randomUUID())
  assert.equal(await handling.hopOf(agentId), 0)
})