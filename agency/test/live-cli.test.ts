import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { Readable } from "node:stream"
import { liveHandlerFixture } from "./live-support.js"
import { runControl, productionControlDependencies, type ControlDependencies } from "../src/cli/control.js"
import { inspectHandlerGeneration } from "../src/platform/singleton.js"
import { exchangeLive } from "../src/live/protocol.js"
import { PRE_LIVE_HANDLER, PRE_NAMES_HANDLER } from "../src/live/errors.js"
import { ONLY_SELF } from "../src/names/naming.js"
import { createNameStore, NAME_RULE } from "../src/names/store.js"
import { BAD_CALLER, OUTSIDE_AGENT, PRE_MESSAGES_HANDLER } from "../src/messaging/model.js"
import { createRecords } from "../src/messaging/records.js"
import { until } from "./control-support.js"

type Fixture = Awaited<ReturnType<typeof liveHandlerFixture>>
function cli(f: Fixture, start: ControlDependencies["start"] = async () => (await inspectHandlerGeneration(f.paths.runtimeRoot, f.adapter))!) {
  return async (args: string[], stdin?: string) => {
    let output = "", errors = ""
    const code = await runControl([...args, "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), start, cwd: () => f.workspace, homes: () => ({ codexHome: join(f.homes, "codex"), claudeHome: join(f.homes, "claude") }),
      ...(stdin === undefined ? {} : { stdin: Readable.from([Buffer.from(stdin)]) }), stdout: value => { output += value }, stderr: value => { errors += value } })
    return { code, reply: JSON.parse(output), errors }
  }
}

test("the CLI starts, prompts, sets, stops, restores and forgets an agent, and reports failures in one shape", async t => {
  const f = await liveHandlerFixture(t), run = cli(f), agentId = randomUUID()
  const started = await run(["start", "--backend", "codex-acp", "--agent", agentId, "--mode", "read-only"])
  assert.equal(started.code, 0)
  assert.deepEqual([started.reply.protocol, started.reply.result.agent.agentId, started.reply.result.agent.live.mode], ["agency-request/1", agentId, "read-only"])
  assert.equal((await run(["prompt", agentId], "hello")).reply.result.text, "answer:hello")
  assert.equal((await run(["set", agentId, "model", "model-b"])).reply.result.agent.live.model, "model-b")
  assert.deepEqual((await run(["agents"])).reply.result.agents.map((row: { agentId: string }) => row.agentId), [agentId])
  assert.equal((await run(["stop", agentId])).reply.result.agent.live, null)
  assert.deepEqual((await run(["excerpt", agentId])).reply.result.turns, [{ role: "user", text: "hello" }, { role: "agent", text: "answer:hello" }])
  assert.equal((await run(["restore", agentId])).reply.result.agent.live.activity, "idle")
  const conflict = await run(["start", "--backend", "codex-acp", "--agent", agentId, "--cwd", f.otherWorkspace])
  assert.deepEqual([conflict.code, conflict.reply.ok, conflict.reply.error.code], [64, false, "INVALID"])
  assert.equal(conflict.errors, conflict.reply.error.message + "\n")
  assert.deepEqual([(await run(["forget", agentId])).reply.error.code, (await run(["stop", agentId])).code], ["INVALID", 0])
  assert.deepEqual((await run(["forget", agentId])).reply.result, { state: "forgotten", agentId })
  assert.equal((await run(["set", agentId])).code, 64)
  assert.equal((await run(["restore", agentId])).code, 66)
  const log = (await run(["log", "--agent", agentId])).reply.result.events.map((event: { type: string }) => event.type)
  assert.ok(log.includes("agent_started") && log.includes("settings_changed") && log.includes("agent_forgotten") && log.includes("request_failed"))
  await f.verifyZeroSurvivors()
})

test("with no Handler running, the CLI lists agents, reads excerpts and the log, and treats a stop as done", async t => {
  const f = await liveHandlerFixture(t), run = cli(f, async () => { throw new Error("automatic startup forbidden") }), { agentId } = await f.start()
  await f.prompt(agentId, "hello")
  await f.stopHandler()
  const agents = await run(["agents"])
  assert.deepEqual([agents.code, agents.reply.result.handlerGeneration, agents.reply.result.agents.map((row: { agentId: string; live: unknown; title: string }) => [row.agentId, row.live, row.title])], [0, null, [[agentId, null, "hello"]]])
  assert.equal((await run(["excerpt", agentId])).reply.result.source, "history")
  assert.equal((await run(["stop", agentId])).reply.result.agent.agentId, agentId)
  assert.equal((await run(["set", agentId, "model", "model-b"])).reply.error.code, "UNAVAILABLE")
  assert.ok((await run(["log"])).reply.result.events.some((event: { type: string }) => event.type === "handler_stopped"))
  await f.verifyZeroSurvivors()
})

test("against a Handler that closes request sockets unanswered, the CLI names the one-time upgrade step", async t => {
  const f = await liveHandlerFixture(t), path = join(f.root, "old.sock"), old = createServer(socket => socket.destroy())
  await new Promise<void>(resolve => old.listen(path, resolve))
  t.after(() => new Promise<void>(resolve => old.close(() => resolve())))
  const run = async (args: string[]) => {
    let output = "", errors = ""
    const code = await runControl([...args, "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), start: async () => (await inspectHandlerGeneration(f.paths.runtimeRoot, f.adapter))!, cwd: () => f.workspace,
      callLive: (_env, request, timeoutMs) => exchangeLive(createConnection(path), request, timeoutMs), stdout: value => { output += value }, stderr: value => { errors += value } })
    return { code, reply: JSON.parse(output), errors }
  }
  for (const args of [["agents"], ["start"], ["models"]]) {
    const result = await run(args)
    assert.equal(result.code, 69)
    assert.deepEqual(result.reply.error, { code: "UNAVAILABLE", message: PRE_LIVE_HANDLER })
    assert.match(result.errors, /:AgencyReload/)
  }
})

test("agy delegate outside an Agency agent fails as INVALID", async t => {
  const saved = process.env.AGENCY_AGENT_ID
  delete process.env.AGENCY_AGENT_ID
  t.after(() => { if (saved === undefined) delete process.env.AGENCY_AGENT_ID; else process.env.AGENCY_AGENT_ID = saved })
  const f = await liveHandlerFixture(t), result = await cli(f)(["delegate", "list"])
  assert.deepEqual([result.code, result.reply.ok, result.reply.error.code, result.reply.error.message], [64, false, "INVALID", "agy delegate must run inside an Agency agent"])
})

test("permissions decide is refused inside an Agency agent", async t => {
  const saved = process.env.AGENCY_AGENT_ID
  process.env.AGENCY_AGENT_ID = randomUUID()
  t.after(() => { if (saved === undefined) delete process.env.AGENCY_AGENT_ID; else process.env.AGENCY_AGENT_ID = saved })
  const f = await liveHandlerFixture(t), starts: number[] = []
  const result = await cli(f, async () => { starts.push(1); throw new Error("the Handler must not be contacted") })(["permissions", "decide", "--input-json", JSON.stringify({ ref: { agentId: randomUUID(), requestId: "1" }, optionId: "allow" })])
  assert.deepEqual([result.code, result.reply.ok, result.reply.error.code, result.reply.error.message], [64, false, "INVALID", "agy permissions decide cannot run inside an Agency agent"])
  assert.deepEqual(starts, [])
})

test("agy permissions dialogs on, then agy permissions dialogs, reports enabled", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f, async () => { throw new Error("the Handler must not be contacted") }), supported = process.platform === "darwin"
  const on = await run(["permissions", "dialogs", "on"])
  if (!supported) {
    assert.deepEqual([on.code, on.reply.error.code, on.reply.error.message], [64, "INVALID", "permission dialogs need macOS"])
    return
  }
  assert.deepEqual([on.code, on.reply.result], [0, { state: "permission-dialogs", enabled: true, supported }])
  const read = await run(["permissions", "dialogs"])
  assert.deepEqual([read.code, read.reply.result], [0, { state: "permission-dialogs", enabled: true, supported }])
  assert.deepEqual((await run(["permissions", "dialogs", "off"])).reply.result, { state: "permission-dialogs", enabled: false, supported })
})

test("agy permissions dialogs on is refused inside an Agency agent", async t => {
  withoutAgentId(t, randomUUID())
  const f = await liveHandlerFixture(t), result = await cli(f, async () => { throw new Error("the Handler must not be contacted") })(["permissions", "dialogs", "on"])
  assert.deepEqual([result.code, result.reply.error.code, result.reply.error.message], [64, "INVALID", "agy permissions dialogs cannot run inside an Agency agent"])
})

function withoutAgentId(t: test.TestContext, value?: string): void {
  const saved = process.env.AGENCY_AGENT_ID
  if (value === undefined) delete process.env.AGENCY_AGENT_ID; else process.env.AGENCY_AGENT_ID = value
  t.after(() => { if (saved === undefined) delete process.env.AGENCY_AGENT_ID; else process.env.AGENCY_AGENT_ID = saved })
}

test("the CLI names an agent, and every agent command accepts the name", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f), agentId = randomUUID()
  assert.equal((await run(["start", "--backend", "codex-acp", "--agent", agentId])).code, 0)
  const named = await run(["name", agentId, "hubble"])
  assert.deepEqual([named.code, named.reply.result.agent.name], [0, "hubble"])
  assert.equal((await run(["prompt", "hubble"], "hi")).reply.result.text, "answer:hi")
  assert.deepEqual((await run(["agents"])).reply.result.agents.map((row: { agentId: string; name: string }) => [row.agentId, row.name]), [[agentId, "hubble"]])
  assert.equal((await run(["set", "hubble", "model", "model-b"])).reply.result.agent.agentId, agentId)
  assert.equal((await run(["cancel", "hubble"])).code, 0)
  assert.equal((await run(["stop", "hubble"])).reply.result.agent.agentId, agentId)
  assert.equal((await run(["excerpt", "hubble"])).code, 0)
  assert.equal((await run(["restore", "hubble"])).reply.result.agent.agentId, agentId)
  assert.equal((await run(["name", "hubble", "--clear"])).code, 0)
  const gone = await run(["stop", "hubble"])
  assert.deepEqual([gone.code, gone.reply.error.message], [66, "no agent is named hubble"])
  const bad = await run(["name", agentId, "Bad"])
  assert.deepEqual([bad.code, bad.reply.error.message], [64, NAME_RULE])
  assert.equal((await run(["name", agentId])).code, 64)
  assert.equal((await run(["stop", "Bad!"])).code, 64)
  await f.verifyZeroSurvivors()
})

test("inside an Agency agent, agy name names only that agent", async t => {
  const a = randomUUID(), b = randomUUID()
  withoutAgentId(t, a)
  const f = await liveHandlerFixture(t), run = cli(f)
  assert.equal((await run(["start", "--backend", "codex-acp", "--agent", a])).code, 0)
  assert.equal((await run(["start", "--backend", "codex-acp", "--agent", b])).code, 0)
  const refused = await run(["name", b, "x"])
  assert.deepEqual([refused.code, refused.reply.error.message], [64, ONLY_SELF])
  assert.equal((await run(["name", a, "x"])).code, 0)
  await f.verifyZeroSurvivors()
})

test("with no Handler running, the CLI resolves names from the names file and forget removes the name", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f, async () => { throw new Error("automatic startup forbidden") }), { agentId } = await f.start()
  assert.equal((await cli(f)(["name", agentId, "scout"])).code, 0)
  await f.prompt(agentId, "hello")
  assert.equal((await cli(f)(["stop", "scout"])).code, 0)
  await f.stopHandler()
  assert.deepEqual((await run(["agents"])).reply.result.agents.map((row: { name: string }) => row.name), ["scout"])
  assert.equal((await run(["transcript", "scout"])).code, 0)
  assert.deepEqual((await run(["forget", "scout"])).reply.result, { state: "forgotten", agentId })
  assert.equal((await createNameStore(f.paths.persistentRoot).list()).has(agentId), false)
  await f.verifyZeroSurvivors()
})

test("agy forget with no Handler running marks the agent's messages to be closed", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f, async () => { throw new Error("automatic startup forbidden") }), { agentId } = await f.start()
  await f.prompt(agentId, "hello")
  await f.stopHandler()
  const forgotten = await run(["forget", agentId])
  assert.deepEqual([forgotten.code, forgotten.reply.result], [0, { state: "forgotten", agentId }])
  assert.deepEqual(await createRecords(f.paths.persistentRoot).forgotten(), [agentId])
  await f.verifyZeroSurvivors()
})

test("a Handler that predates names is reported with the restart step", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t)
  let output = ""
  const code = await runControl(["stop", "hubble", "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), cwd: () => f.workspace,
    inspect: async () => ({ disposition: "live", record: { phase: "ready", generation: "g" } }) as never,
    callLive: async () => ({ ok: false, error: { code: "INVALID", message: "unknown operation resolve" } }) as never, stdout: value => { output += value }, stderr: () => {} })
  assert.equal(code, 69)
  assert.deepEqual(JSON.parse(output).error, { code: "UNAVAILABLE", message: PRE_NAMES_HANDLER })
})

test("agy send, reply and messages work inside an Agency agent on one Handler", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f), a = (await f.start()).agentId, b = (await f.start()).agentId
  const users = async (agentId: string): Promise<string[]> => ((await f.excerpt(agentId, 8)) as { turns: Array<{ role: string; text: string }> }).turns.filter(turn => turn.role === "user").map(turn => turn.text)
  process.env.AGENCY_AGENT_ID = a
  const sent = await run(["send", b], "held")
  assert.equal(sent.code, 0)
  assert.equal(sent.reply.result.state, "accepted")
  const { messageId, to } = sent.reply.result as { messageId: string; to: { agentId: string; host: string } }
  assert.equal(to.agentId, b)
  const id8 = messageId.slice(0, 8)
  await until(async () => (await users(b)).some(text => text.startsWith("[Agency message " + id8 + " from " + a.slice(0, 8) + " · " + to.host + " · request]")) ? true : undefined, 15000)
  const listed = await run(["messages"])
  assert.equal(listed.code, 0)
  assert.deepEqual(listed.reply.result.messages.map((row: { messageId: string; direction: string }) => [row.messageId, row.direction]), [[messageId, "sent"]])
  process.env.AGENCY_AGENT_ID = b
  const replied = await run(["reply", id8, "--final"], "done")
  assert.equal(replied.code, 0)
  assert.deepEqual([replied.reply.result.state, replied.reply.result.reply, replied.reply.result.final], ["replied", 1, true])
  await until(async () => (await users(a)).some(text => text.startsWith("[Agency message " + id8 + " · final reply 1 · from " + b.slice(0, 8) + " · " + to.host + "]")) ? true : undefined, 15000)
  await f.releasePrompts()
  await until(async () => (await f.agents()).every(row => row.live?.activity === "idle") ? true : undefined, 15000)
  delete process.env.AGENCY_AGENT_ID
  const outside = await run(["send", b], "hi")
  assert.deepEqual([outside.code, outside.reply.error.code, outside.reply.error.message], [64, "INVALID", OUTSIDE_AGENT])
  process.env.AGENCY_AGENT_ID = "not-an-agent"
  const badCaller = await run(["messages"])
  assert.deepEqual([badCaller.code, badCaller.reply.error.code, badCaller.reply.error.message], [64, "INVALID", BAD_CALLER])
  await f.verifyZeroSurvivors()
})

test("agy forget on a running Handler closes the forgotten sender's open messages", async t => {
  withoutAgentId(t)
  const f = await liveHandlerFixture(t), run = cli(f), a = (await f.start()).agentId, b = (await f.start()).agentId
  process.env.AGENCY_AGENT_ID = a
  const { messageId } = (await run(["send", b], "held")).reply.result as { messageId: string }
  const records = createRecords(f.paths.persistentRoot)
  await until(async () => (await records.received.get(messageId))?.state === "working" ? true : undefined, 15000)
  process.env.AGENCY_AGENT_ID = b
  assert.equal((await run(["reply", messageId.slice(0, 8)], "progress")).code, 0)
  await f.releasePrompts()
  await until(async () => (await records.received.get(messageId))?.state === "open" && (await f.agents()).every(row => row.live?.activity === "idle") ? true : undefined, 15000)
  delete process.env.AGENCY_AGENT_ID
  assert.equal((await run(["stop", a])).code, 0)
  assert.deepEqual((await run(["forget", a])).reply.result, { state: "forgotten", agentId: a })
  assert.equal(await records.sent.get(messageId), null)
  await until(async () => (await records.received.get(messageId))?.closedReason === "gone" ? true : undefined, 15000)
  assert.deepEqual(await records.forgotten(), [])
  await f.verifyZeroSurvivors()
})

test("a Handler that predates messaging is reported with the restart step", async t => {
  withoutAgentId(t, randomUUID())
  const f = await liveHandlerFixture(t)
  let output = ""
  const code = await runControl(["send", randomUUID(), "--json"], { ...productionControlDependencies(), environment: async () => ({ paths: f.paths, adapter: f.adapter }), cwd: () => f.workspace, stdin: Readable.from([Buffer.from("hi")]),
    inspect: async () => ({ disposition: "live", record: { phase: "ready", generation: "g" } }) as never,
    callLive: async () => ({ ok: false, error: { code: "INVALID", message: "unknown operation send" } }) as never, stdout: value => { output += value }, stderr: () => {} })
  assert.equal(code, 69)
  assert.deepEqual(JSON.parse(output).error, { code: "UNAVAILABLE", message: PRE_MESSAGES_HANDLER })
})

test("sessions returns live local rows and remote hosts", async t => {
  const f = await liveHandlerFixture(t), liveId = randomUUID(), stoppedId = randomUUID()
  await f.start({ agentId: liveId })
  await f.start({ agentId: stoppedId })
  await f.stop(stoppedId)
  const result = await f.request({ op: "sessions" })
  assert.equal(result.state, "sessions")
  const sessions = result as { agents: { agentId: string }[]; hosts: unknown[] }
  assert.deepEqual([sessions.agents.map(row => row.agentId), sessions.hosts], [[liveId], []])
  await f.verifyZeroSurvivors()
})