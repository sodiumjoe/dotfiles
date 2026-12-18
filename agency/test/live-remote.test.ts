import { fixtureBridgeSpawner } from "./fixtures/fixture-bridge.js"
import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { liveHandlerFixture } from "./live-support.js"
import { until } from "./control-support.js"
import { connectBridge } from "../src/bridge/ssh.js"
import { connectHandlerBridge } from "../src/bridge/handler-client.js"
import { createNameStore } from "../src/names/store.js"
import { NOT_CONNECTED, OLD_LAPTOP } from "../src/names/naming.js"
import { REQUEST_PROTOCOL } from "../src/live/protocol.js"
import { runRuntimeEntryHelper } from "../src/entry/cli.js"
import { inspectHandlerGeneration } from "../src/platform/singleton.js"
import { CHILDREN_REFUSED } from "../src/messaging/model.js"
import { createRecords } from "../src/messaging/records.js"
import { beta, gamma, receivedRecord, requestItem } from "./messaging-support.js"

async function bridgeTo(t: import("node:test").TestContext, f: Awaited<ReturnType<typeof liveHandlerFixture>>) {
  const record = await f.handler(), hostId = f.paths.hostKey, spawnBridge = await fixtureBridgeSpawner()
  const transport = await connectBridge({ hostId, hostname: "fixture" }, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"], processFactory: () => spawnBridge(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-remote.js", import.meta.url)), JSON.stringify({ root: f.paths.runtimeRoot, hostId, handlerGeneration: record.generation })], { stdio: ["pipe", "pipe", "pipe"] }) })
  t.after(() => transport.close())
  return { record, transport }
}
async function remote(t: import("node:test").TestContext) {
  const f = await liveHandlerFixture(t)
  return { f, ...await bridgeTo(t, f) }
}

test("a remote serves its live agents and a change doorbell", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t), { agentId } = await f.start()
  assert.ok(transport.hello.capabilities.includes("live-read") && transport.hello.capabilities.includes("live-wait"))
  const stopped = await f.start()
  await f.prompt(stopped.agentId, "hello")
  await f.stop(stopped.agentId)
  const list = await transport.request("live-read", { op: "agents" }) as { handlerGeneration: string; agents: Array<{ agentId: string }> }
  assert.equal(list.handlerGeneration, (await f.handler()).generation)
  assert.deepEqual(list.agents.map(row => row.agentId), [agentId])
  const wait = (after: string | null, waitMs: number) => transport.request("live-wait", { after, waitMs }, { timeoutMs: waitMs + 5000 }) as Promise<{ revision: string }>
  const first = (await wait(null, 8000)).revision
  const started = Date.now()
  assert.equal((await wait(first, 500)).revision, first)
  assert.ok(Date.now() - started >= 450)
  const changing = wait(first, 8000), since = Date.now()
  await f.start()
  assert.notEqual((await changing).revision, first)
  assert.ok(Date.now() - since < 7000)
  await assert.rejects(transport.request("live-read", { op: "stop", agentId }))
  await assert.rejects(transport.request("live-wait", { after: null, waitMs: 9000 }))
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("a bridge closes when the Handler behind it stops", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await f.stopHandler()
  const closed = await Promise.race([transport.closed.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 10000))])
  assert.ok(closed, "the bridge stayed open after its Handler stopped")
  await f.restart()
  await f.verifyZeroSurvivors()
})

test("a remote serves excerpts, approvals and decisions on the request channel", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t), { agentId } = await f.start()
  await f.prompt(agentId, "hello")
  assert.ok(transport.hello.capabilities.includes("live-request"))
  const excerpt = await transport.request("live-request", { op: "excerpt", agentId, turns: 4 }) as { ok: boolean; result: { turns: unknown[] } }
  assert.ok(excerpt.ok)
  assert.deepEqual(excerpt.result.turns, [{ role: "user", text: "hello" }, { role: "agent", text: "answer:hello" }])
  const permissions = await transport.request("live-request", { op: "permissions" }) as { ok: boolean; result: { state: string; snapshot: { hostId: string } } }
  assert.ok(permissions.ok)
  assert.deepEqual([permissions.result.state, permissions.result.snapshot.hostId], ["permissions", f.paths.hostKey])
  const handler = await f.handler()
  const ref = { hostId: f.paths.hostKey, target: { agentId, handlerGeneration: handler.generation, providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 }
  const decided = await transport.request("live-request", { op: "decide", ref, optionId: "allow" }) as { ok: boolean; result: { state: string; receipt: { state: string } } }
  assert.ok(decided.ok)
  assert.deepEqual([decided.result.state, decided.result.receipt.state], ["permission", "stale"])
  await assert.rejects(transport.request("live-request", { op: "stop", agentId }))
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("the devbox entry helper attaches through its own Handler's bridge", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t), started = await f.start(), handler = await f.handler()
  const ref = { hostId: f.paths.hostKey, target: { agentId: started.agentId, handlerGeneration: handler.generation, providerGeneration: started.live!.providerGeneration } }
  const commandId = randomUUID()
  assert.equal((await transport.request("entry-open", { commandId, ref }) as { state: string }).state, "opened")
  const attached: string[][] = []
  const deps = { environment: async () => ({ paths: f.paths, adapter: f.adapter }), inspect: (env: { paths: typeof f.paths; adapter: typeof f.adapter }) => inspectHandlerGeneration(env.paths.runtimeRoot, env.adapter), connect: connectHandlerBridge, stderr: () => {} }
  assert.equal(await runRuntimeEntryHelper([commandId, "--target-json", JSON.stringify(ref)], deps, async (file, args) => { attached.push([file, ...args]); return 0 }), 0)
  assert.equal(attached[0]?.[0], "tmux")
  const other = { ...ref, target: { ...ref.target, providerGeneration: randomUUID() } }
  assert.equal(await runRuntimeEntryHelper([commandId, "--target-json", JSON.stringify(other)], deps, async () => 0), 75)
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("closing an editor rings the doorbell, and the remote rows carry attention counts", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  const a = await f.connect(), b = await f.connect()
  await a.request("initialize", { protocolVersion: 1 }); await b.request("initialize", { protocolVersion: 1 })
  const s = await a.request("session/new", { cwd: f.workspace, mcpServers: [] }), sessionId = String(s.sessionId)
  await b.request("session/load", { sessionId, cwd: f.workspace, mcpServers: [] })
  const live = async () => ((await transport.request("live-read", { op: "agents" })) as { agents: Array<{ agentId: string; live: { pendingApprovals: number; editors: number } }> }).agents.find(row => row.agentId === sessionId.slice(7))!.live
  assert.deepEqual([(await live()).pendingApprovals, (await live()).editors], [0, 2])
  const wait = (after: string | null, waitMs: number) => transport.request("live-wait", { after, waitMs }, { timeoutMs: waitMs + 5000 }) as Promise<{ revision: string }>
  const before = (await wait(null, 8000)).revision
  const changing = wait(before, 8000), since = Date.now()
  b.close()
  assert.notEqual((await changing).revision, before)
  assert.ok(Date.now() - since < 7000)
  assert.equal((await live()).editors, 1)
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("the runtime bridge forwards delegate requests", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t), { agentId } = await f.start(), seen: unknown[] = []
  transport.peer.onRequest(async (channel, payload) => {
    if (channel !== "delegate") throw new Error("unexpected " + channel)
    seen.push(payload)
    return { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result: { state: "children", children: [] } }
  })
  const result = await f.request({ op: "delegate", action: "list", callerAgentId: agentId, cwd: f.paths.runtimeRoot })
  assert.deepEqual(result, { state: "delegate", value: { state: "children", children: [] } })
  assert.equal(seen.length, 1)
  assert.equal((seen[0] as { op: string }).op, "list")
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("a remote answers the index read with indexed, named and live agents and keeps the laptop's confirmation", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t), a = (await f.start()).agentId, b = (await f.start()).agentId
  await f.prompt(b, "hello")
  await f.stop(b)
  const c = randomUUID(), store = createNameStore(f.paths.persistentRoot)
  await store.set(a, "scout")
  await store.set(c, "ghost")
  const confirmed = { hostLabel: "climate", names: [{ agentId: a, name: "scout" }] }
  const reply = await transport.request("live-request", { op: "index", confirmed }) as { ok: boolean; result: { state: string; agents: unknown[] } }
  assert.ok(reply.ok)
  assert.equal(reply.result.state, "index")
  const expected = [{ agentId: a, name: "scout", live: true }, { agentId: b, name: null, live: false }, { agentId: c, name: "ghost", live: false }].sort((x, y) => x.agentId < y.agentId ? -1 : 1)
  assert.deepEqual(reply.result.agents, expected)
  assert.deepEqual(await store.confirmed(), confirmed)
  const bad = await transport.request("live-request", { op: "index", confirmed: { hostLabel: 5, names: [] } }) as { ok: boolean; error: { code: string } }
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, "INVALID")
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("the runtime bridge forwards a devbox's names requests, and the devbox reports an older or absent laptop", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, seen: Array<[string, unknown]> = []
  let refuse = false
  transport.peer.onRequest(async (channel, payload) => {
    seen.push([channel, payload])
    if (refuse) throw new Error("UNSUPPORTED_CAPABILITY")
    const confirmed = { hostLabel: "climate", names: [{ agentId: a, name: "scout" }] }
    return { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result: { state: "claimed", agent: { agentId: a, hostId: f.paths.hostKey, host: "climate", name: "scout" }, confirmed } }
  })
  const named = await f.request({ op: "name", target: a, name: "scout" }) as { state: string; agent: { agentId: string; host: string; name: string } }
  assert.deepEqual([named.state, named.agent.agentId, named.agent.host, named.agent.name], ["named", a, "climate", "scout"])
  assert.deepEqual(seen, [["names", { op: "claim", agentId: a, name: "scout" }]])
  assert.equal((await createNameStore(f.paths.persistentRoot).list()).get(a), "scout")
  refuse = true
  assert.deepEqual(await f.failure(f.request({ op: "name", target: a, name: "scout2" })), { code: "UNAVAILABLE", message: OLD_LAPTOP })
  transport.close(); await transport.closed
  const absent = await until(async () => {
    const failure = await f.failure(f.request({ op: "name", target: a, name: "scout2" }))
    return failure.message === NOT_CONNECTED ? failure : undefined
  }, 15000)
  assert.equal(absent.code, "UNAVAILABLE")
  const resolved = await f.request({ op: "resolve", target: "scout" }) as { state: string; agent: { agentId: string; host: string } }
  assert.deepEqual([resolved.state, resolved.agent.agentId, resolved.agent.host], ["resolved", a, "climate"])
  await f.verifyZeroSurvivors()
})

test("a devbox sends to an agent on another host through the laptop, and reports a lost reply as pending", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, records = createRecords(f.paths.persistentRoot), seen: Array<[string, Record<string, unknown>]> = []
  let mode: "stored" | "pending" | "older" = "stored"
  const ok = (result: unknown) => ({ protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result })
  transport.peer.onRequest(async (channel, payload) => {
    const value = payload as Record<string, unknown>
    seen.push([channel, value])
    if (channel === "names" && value.op === "resolve") return ok({ state: "resolved", agent: { agentId: value.target, hostId: gamma, host: "gamma", name: null } })
    if (channel !== "message") throw new Error("unexpected " + channel)
    if (mode === "older") throw new Error("UNSUPPORTED_CAPABILITY")
    return ok(mode === "stored" ? { state: "stored", reason: null } : { state: "pending" })
  })
  const send = (target = randomUUID()) => f.request({ op: "send", callerAgentId: a, target, text: "hello" }) as Promise<{ state: string; messageId: string; to: { agentId: string; hostId: string; host: string } }>
  const accepted = await send()
  assert.deepEqual([accepted.state, accepted.to.hostId, accepted.to.host], ["accepted", gamma, "gamma"])
  assert.equal((await records.sent.get(accepted.messageId))?.state, "accepted")
  const forwarded = seen.filter(([channel]) => channel === "message").map(([, value]) => value)
  assert.equal(forwarded.length, 1)
  const item = forwarded[0]!.item as { key: { senderHostId: string; senderAgentId: string; messageId: string; kind: string }; receiver: { hostId: string; agentId: string } }
  assert.deepEqual([forwarded[0]!.op, item.key.senderHostId, item.key.senderAgentId, item.key.messageId, item.key.kind, item.receiver], ["send", f.paths.hostKey, a, accepted.messageId, "request", { hostId: gamma, agentId: accepted.to.agentId }])
  mode = "pending"
  const pending = await send()
  assert.equal(pending.state, "pending")
  const outgoing = await transport.request("live-request", { op: "message-outgoing" }, { timeoutMs: 10000 }) as { ok: boolean; result: { items: Array<{ key: { messageId: string } }> } }
  assert.deepEqual(outgoing.result.items.map(value => value.key.messageId), [pending.messageId])
  mode = "older"
  assert.deepEqual(await f.failure(send()), { code: "UNAVAILABLE", message: OLD_LAPTOP })
  transport.close(); await transport.closed
  const absent = await until(async () => {
    const failure = await f.failure(send())
    return failure.message === NOT_CONNECTED ? failure : undefined
  }, 15000)
  assert.equal(absent.code, "UNAVAILABLE")
  await f.verifyZeroSurvivors()
})

test("forgetting a named agent on a connected devbox frees its name on the laptop, and a failure does not fail the forget", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, b = (await f.start()).agentId, seen: unknown[] = []
  let refuse = false
  transport.peer.onRequest(async (channel, payload) => {
    if (channel !== "names") throw new Error("unexpected " + channel)
    seen.push(payload)
    if (refuse) throw new Error("UNSUPPORTED_CAPABILITY")
    const { agentId, name } = payload as { agentId: string; name: string | null }
    return { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result: { state: "claimed", agent: { agentId, hostId: f.paths.hostKey, host: "climate", name }, confirmed: { hostLabel: "climate", names: [] } } }
  })
  await f.request({ op: "name", target: a, name: "scout" })
  await f.request({ op: "name", target: b, name: "ranger" })
  for (const agentId of [a, b]) { await f.prompt(agentId, "hello"); await f.stop(agentId) }
  assert.deepEqual(await f.forget(a), { state: "forgotten", agentId: a })
  assert.deepEqual(seen.slice(2), [{ op: "claim", agentId: a, name: null }])
  refuse = true
  assert.deepEqual(await f.forget(b), { state: "forgotten", agentId: b })
  assert.deepEqual(seen.slice(3), [{ op: "claim", agentId: b, name: null }])
  assert.deepEqual((await f.events()).filter(event => event.type === "name_release_failed").map(event => [event.agentId, event.message]), [[b, OLD_LAPTOP]])
  assert.equal((await createNameStore(f.paths.persistentRoot).list()).size, 0)
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("the laptop's hello through the bridge records the hub and pool marker and makes that bridge the relay owner, and a pool box refuses messaging", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, b = (await f.start()).agentId, hub = "e".repeat(64), records = createRecords(f.paths.persistentRoot)
  const hello = (body: Record<string, unknown>) => transport.request("live-request", { op: "message-hello", hubHostId: hub, pool: false, removed: [], ...body }, { timeoutMs: 10000 }) as Promise<{ ok: boolean; result: { state: string; handlerGeneration: string; empty: boolean; owner: boolean }; error: { code: string; message: string } }>
  const first = await hello({})
  assert.ok(first.ok)
  assert.deepEqual(first.result, { state: "hello", handlerGeneration: (await f.handler()).generation, empty: true, owner: true })
  const state = await records.host()
  assert.deepEqual([state.hubHostId, state.pool, typeof state.at], [hub, false, "string"])
  assert.ok((await hello({ pool: null })).ok)
  assert.equal((await records.host()).pool, false)
  assert.ok((await hello({ pool: true })).ok)
  assert.equal((await records.host()).pool, true)
  assert.deepEqual(await f.failure(f.request({ op: "send", callerAgentId: a, target: b, text: "hi" })), { code: "INVALID", message: CHILDREN_REFUSED })
  const item = requestItem({ sender: { hostId: beta }, receiver: { hostId: f.paths.hostKey, agentId: a } })
  const stored = await transport.request("live-request", { op: "message-store", item, from: { name: "scout", host: "beta" } }, { timeoutMs: 10000 }) as { ok: boolean; error: { code: string; message: string } }
  assert.deepEqual([stored.ok, stored.error.message], [false, CHILDREN_REFUSED])
  const own = await hello({ hubHostId: f.paths.hostKey })
  assert.deepEqual([own.ok, own.error.code], [false, "INVALID"])
  assert.deepEqual([(await hello({ removed: Array.from({ length: 1025 }, () => beta) })).ok, (await hello({ pool: "yes" })).ok], [false, false])
  assert.equal((await records.host()).hubHostId, hub)
  const moved = "d".repeat(64)
  assert.ok((await hello({ hubHostId: moved })).ok)
  assert.equal((await records.host()).hubHostId, moved)
  assert.deepEqual((await f.events()).filter(event => event.type === "message_hub_changed").map(event => [event.from, event.to]), [[hub, moved]])
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("the laptop's hello applies each host removal once and records it", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, records = createRecords(f.paths.persistentRoot)
  const received = receivedRecord({ receiverAgentId: a, sender: { hostId: gamma, agentId: randomUUID() } })
  await records.received.put(received)
  const hello = (removed: string[]) => transport.request("live-request", { op: "message-hello", hubHostId: "e".repeat(64), pool: false, removed }, { timeoutMs: 10000 }) as Promise<{ ok: boolean }>
  assert.ok((await hello([gamma, gamma, f.paths.hostKey])).ok)
  assert.deepEqual(Object.keys((await records.host()).removed), [gamma])
  assert.deepEqual([(await records.received.get(received.messageId))?.state, (await records.received.get(received.messageId))?.closedReason, await records.tombstones.has("received", received.messageId)], ["closed", "removed", true])
  assert.ok((await hello([gamma])).ok)
  assert.equal((await f.events()).filter(event => event.type === "message_hosts_removed").length, 1)
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("a laptop hello identifies the relay owner even when applying its removals fails, and the removal is applied on a later hello", { timeout: 60000 }, async t => {
  const { f, transport } = await remote(t)
  await until(async () => await stat(join(f.paths.persistentRoot, "relay-owner.json")).then(() => true, () => undefined), 15000)
  const a = (await f.start()).agentId, records = createRecords(f.paths.persistentRoot), directory = join(f.paths.persistentRoot, "messages", "received")
  const received = receivedRecord({ receiverAgentId: a, sender: { hostId: gamma, agentId: randomUUID() } })
  await records.received.put(received)
  await chmod(directory, 0o500)
  t.after(() => chmod(directory, 0o700))
  const hello = () => transport.request("live-request", { op: "message-hello", hubHostId: "e".repeat(64), pool: false, removed: [gamma] }, { timeoutMs: 10000 }) as Promise<{ ok: boolean; result: { owner: boolean } }>
  const first = await hello()
  assert.deepEqual([first.ok, first.result.owner], [true, true])
  assert.deepEqual(Object.keys((await records.host()).removed), [])
  assert.equal((await records.received.get(received.messageId))?.state, "open")
  assert.equal((await f.events()).filter(event => event.type === "message_removal_failed").length, 1)
  await chmod(directory, 0o700)
  assert.ok((await hello()).ok)
  assert.deepEqual(Object.keys((await records.host()).removed), [gamma])
  assert.equal((await records.received.get(received.messageId))?.closedReason, "removed")
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})

test("a stored project is on live and stopped rows, liveRows included, and forget removes it", { timeout: 60000 }, async t => {
  const f = await liveHandlerFixture(t), { agentId } = await f.start(), file = join(f.paths.persistentRoot, "projects", "session-projects.json")
  await f.prompt(agentId, "hello")
  await f.stopHandler()
  await mkdir(join(f.paths.persistentRoot, "projects"), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify({ version: 1, agents: { [agentId]: "agency-session-labels" } }), { mode: 0o600 })
  await f.restart()
  const listed = async () => (await f.agents()).find(row => row.agentId === agentId)
  assert.deepEqual([(await listed())?.live, (await listed())?.project], [null, "agency-session-labels"])
  assert.equal((await f.restore(agentId)).project, "agency-session-labels")
  assert.equal((await listed())?.project, "agency-session-labels")
  const { transport } = await bridgeTo(t, f)
  const served = await transport.request("live-read", { op: "agents" }) as { agents: Array<{ agentId: string; project: string | null }> }
  assert.equal(served.agents.find(row => row.agentId === agentId)?.project, "agency-session-labels")
  const stopped = await f.stop(agentId)
  assert.deepEqual([stopped.live, stopped.project], [null, "agency-session-labels"])
  await f.forget(agentId)
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).agents, {})
  transport.close(); await transport.closed; await f.verifyZeroSurvivors()
})