import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { JsonObject } from "../src/agent/session-config.js"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import { createHostRole, type HostRole } from "../src/hosts/role.js"
import { RequestError } from "../src/live/errors.js"
import { REQUEST_PROTOCOL } from "../src/live/protocol.js"
import { createNameHub } from "../src/names/hub.js"
import { createHostLabel, createNaming, NOT_CONNECTED, OLD_LAPTOP, ONLY_SELF, resolveStored } from "../src/names/naming.js"
import { createNameStore } from "../src/names/store.js"

const own = "d".repeat(64), beta = "b".repeat(64), gamma = "c".repeat(64), laptop = "f".repeat(64), generation = "00000000-0000-4000-8000-0000000000ff"
const A = "a1000000-0000-4000-8000-000000000001", B = "a2000000-0000-4000-8000-000000000002", U = "e1000000-0000-4000-8000-000000000009"
const b1 = "b1000000-0000-4000-8000-000000000001", g1 = "c1000000-0000-4000-8000-000000000001"
const INVALID_REPLY = "the laptop sent an invalid reply"
const remote = (hostId: string, name: string): RemoteHost =>
  ({ hostId, hostname: name + ".example", name, state: "online", since: null, handlerGeneration: generation, agents: [], error: null })
const rejects = (code: string, message: string) => (error: unknown) => error instanceof RequestError && error.code === code && error.message === message
const reply = (result: unknown) => ({ protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true, result })

async function setup(t: { after(fn: () => Promise<void>): void }, role: HostRole = "standalone") {
  const root = await mkdtemp(join(tmpdir(), "agency-naming-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state: { role: HostRole; owners: number; answer(payload: JsonObject): Promise<unknown> } = { role, owners: 0, answer: () => Promise.reject(new Error("HOST_UNAVAILABLE")) }
  const calls: JsonObject[] = [], store = createNameStore(root), roleOf = async () => state.role
  const label = createHostLabel({ role: roleOf, store, hostname: () => "devbox-7.example" })
  const hub = createNameHub({ root, hostId: own, local: store, hosts: () => [remote(beta, "beta"), remote(gamma, "gamma")], ownLabel: label })
  await hub.load()
  const naming = createNaming({ hostId: own, store, hub, role: roleOf, hostLabel: label, known: async agentId => agentId === A || agentId === B, owners: () => state.owners,
    upward: async payload => { calls.push(payload); return state.answer(payload) } })
  return { root, state, calls, store, hub, label, naming }
}

test("the host label is laptop only on the hub", async t => {
  const { state, store, label } = await setup(t)
  state.role = "hub"
  assert.equal(await label(), "laptop")
  state.role = "standalone"
  assert.equal(await label(), "devbox-7")
  state.role = "devbox"
  assert.equal(await label(), "devbox-7")
  await store.confirm({ hostLabel: "climate", names: [] })
  assert.equal(await label(), "climate")
  state.role = "standalone"
  assert.equal(await label(), "devbox-7")
})

test("a standalone Handler names against every known name, and an agent may name only itself", async t => {
  const { naming, calls } = await setup(t)
  assert.deepEqual(await naming.name({ target: A, name: "hubble" }), { agentId: A, hostId: own, host: "devbox-7", name: "hubble" })
  await assert.rejects(naming.name({ target: B, name: "hubble" }), rejects("INVALID", "the name hubble is taken by agent " + A.slice(0, 8) + " on devbox-7"))
  await assert.rejects(naming.name({ target: A, name: "x", callerAgentId: B }), rejects("INVALID", ONLY_SELF))
  assert.deepEqual(await naming.name({ target: "hubble", name: "hub2", callerAgentId: A }), { agentId: A, hostId: own, host: "devbox-7", name: "hub2" })
  await assert.rejects(naming.name({ target: A, name: "Bad" }), rejects("INVALID", "a name is a lowercase letter followed by up to 31 lowercase letters, digits, hyphens or underscores"))
  assert.deepEqual(await naming.resolve("hub2", "local"), { agentId: A, hostId: own, host: "devbox-7", name: "hub2" })
  assert.deepEqual(calls, [])
})

test("a devbox names through the laptop and keeps the confirmation", async t => {
  const { state, calls, store, naming } = await setup(t, "devbox")
  state.owners = 1
  const agent = { agentId: A, hostId: own, host: "climate", name: "hubble" }
  state.answer = async () => reply({ state: "claimed", agent, confirmed: { hostLabel: "climate", names: [{ agentId: A, name: "hubble" }] } })
  assert.deepEqual(await naming.name({ target: A, name: "hubble" }), agent)
  assert.deepEqual(calls, [{ op: "claim", agentId: A, name: "hubble" }])
  assert.deepEqual(await store.list(), new Map([[A, "hubble"]]))
  assert.equal(await naming.hostLabel(), "climate")
  state.owners = 0
  assert.deepEqual(await naming.resolve("hubble", "local"), agent)
  await store.set(A, "renamed")
  await assert.rejects(naming.resolve("hubble", "local"), rejects("UNAVAILABLE", NOT_CONNECTED))
  assert.equal(calls.length, 1)
})

test("a devbox releases a forgotten agent's name through the laptop only while connected", async t => {
  const { state, calls, store, naming } = await setup(t, "devbox")
  await naming.release(U)
  assert.deepEqual(calls, [])
  state.owners = 1
  state.answer = async () => reply({ state: "claimed", agent: { agentId: U, hostId: own, host: "climate", name: null }, confirmed: { hostLabel: "climate", names: [] } })
  await naming.release(U)
  assert.deepEqual(calls, [{ op: "claim", agentId: U, name: null }])
  assert.deepEqual(await store.confirmed(), { hostLabel: "climate", names: [] })
  state.answer = async () => { throw new Error("UNSUPPORTED_CAPABILITY") }
  await assert.rejects(naming.release(U), rejects("UNAVAILABLE", OLD_LAPTOP))
  state.role = "standalone"
  await naming.release(U)
  assert.equal(calls.length, 2)
})

test("a devbox refuses naming when disconnected or when the laptop runs an older build", async t => {
  const { state, calls, store, naming } = await setup(t, "devbox")
  await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("UNAVAILABLE", NOT_CONNECTED))
  assert.equal(calls.length, 0)
  state.owners = 1
  state.answer = () => Promise.reject(new Error("UNSUPPORTED_CAPABILITY"))
  await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("UNAVAILABLE", OLD_LAPTOP))
  state.answer = () => Promise.reject(new Error("HOST_UNAVAILABLE"))
  await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("UNAVAILABLE", NOT_CONNECTED))
  const taken = "the name hubble is taken by agent " + b1.slice(0, 8) + " on beta"
  state.answer = async () => ({ protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: false, error: { code: "INVALID", message: taken } })
  await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("INVALID", taken))
  assert.equal((await store.list()).size, 0)
  assert.deepEqual(await store.confirmed(), { hostLabel: null, names: [] })
})

test("a devbox refuses a laptop reply that does not match its claim", async t => {
  const { state, store, naming } = await setup(t, "devbox")
  state.owners = 1
  const agent = { agentId: A, hostId: own, host: "climate", name: "hubble" }, confirmed = { hostLabel: "climate", names: [{ agentId: A, name: "hubble" }] }
  const replies = [
    reply({ state: "claimed", agent: { ...agent, hostId: beta }, confirmed }),
    reply({ state: "claimed", agent: { ...agent, agentId: B }, confirmed }),
    reply({ state: "claimed", agent: { ...agent, name: "other" }, confirmed }),
    reply({ state: "claimed", agent, confirmed: { hostLabel: "climate", names: [{ agentId: A, name: "Bad" }] } }),
    reply({ state: "resolved", agent }),
    { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: true },
    { protocol: REQUEST_PROTOCOL, requestId: randomUUID(), ok: false, error: { code: "WEIRD", message: "x" } },
    "nonsense",
  ]
  for (const answer of replies) {
    state.answer = async () => answer
    await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("FAILED", INVALID_REPLY))
  }
  assert.equal((await store.list()).size, 0)
  assert.deepEqual(await store.confirmed(), { hostLabel: null, names: [] })
  state.answer = async () => reply({ state: "resolved", agent: { ...agent, hostId: "abc", name: "scout" } })
  await assert.rejects(naming.resolve("scout", "any"), rejects("FAILED", INVALID_REPLY))
})

test("a devbox labels its own agents itself and refuses a claim whose host label disagrees with the confirmation", async t => {
  const { state, store, naming } = await setup(t, "devbox")
  state.owners = 1
  state.answer = async () => reply({ state: "resolved", agent: { agentId: U, hostId: own, host: "laptop", name: "scout" } })
  assert.deepEqual(await naming.resolve("scout", "local"), { agentId: U, hostId: own, host: "devbox-7", name: "scout" })
  assert.deepEqual(await naming.resolve(U, "any"), { agentId: U, hostId: own, host: "devbox-7", name: "scout" })
  state.answer = async () => reply({ state: "claimed", agent: { agentId: A, hostId: own, host: "other", name: "hubble" }, confirmed: { hostLabel: "climate", names: [{ agentId: A, name: "hubble" }] } })
  await assert.rejects(naming.name({ target: A, name: "hubble" }), rejects("FAILED", INVALID_REPLY))
  assert.equal((await store.list()).size, 0)
  state.answer = async () => reply({ state: "claimed", agent: { agentId: A, hostId: own, host: "laptop", name: "hubble" }, confirmed: { hostLabel: null, names: [{ agentId: A, name: "hubble" }] } })
  assert.deepEqual(await naming.name({ target: A, name: "hubble" }), { agentId: A, hostId: own, host: "devbox-7", name: "hubble" })
})

test("a devbox sends one claim at a time, so an older reply cannot overwrite a newer name", async t => {
  const { state, calls, store, naming } = await setup(t, "devbox")
  state.owners = 1
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  state.answer = async payload => {
    const name = payload.name as string
    if (name === "one") await held
    return reply({ state: "claimed", agent: { agentId: A, hostId: own, host: "climate", name }, confirmed: { hostLabel: "climate", names: [{ agentId: A, name }] } })
  }
  const first = naming.name({ target: A, name: "one" }), second = naming.name({ target: A, name: "two" })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(calls, [{ op: "claim", agentId: A, name: "one" }])
  release()
  assert.equal((await first).name, "one")
  assert.equal((await second).name, "two")
  assert.deepEqual(await store.list(), new Map([[A, "two"]]))
  assert.deepEqual(await store.confirmed(), { hostLabel: "climate", names: [{ agentId: A, name: "two" }] })
  state.answer = async () => { throw new Error("HOST_UNAVAILABLE") }
  await assert.rejects(naming.name({ target: A, name: "three" }), rejects("UNAVAILABLE", NOT_CONNECTED))
  state.answer = async payload => reply({ state: "claimed", agent: { agentId: A, hostId: own, host: "climate", name: payload.name }, confirmed: { hostLabel: "climate", names: [{ agentId: A, name: payload.name as string }] } })
  assert.equal((await naming.name({ target: A, name: "four" })).name, "four")
})

test("a devbox resolves an unconfirmed name only through the laptop", async t => {
  const { state, calls, store, naming } = await setup(t, "devbox")
  await store.set(A, "scout")
  await assert.rejects(naming.resolve("scout", "local"), rejects("UNAVAILABLE", NOT_CONNECTED))
  assert.equal(calls.length, 0)
  state.owners = 1
  const there = { agentId: U, hostId: laptop, host: "laptop", name: "scout" }
  state.answer = async () => reply({ state: "resolved", agent: there })
  await assert.rejects(naming.resolve("scout", "local"), rejects("INVALID", "agent scout is on laptop, not on this host"))
  assert.deepEqual(await naming.resolve("scout", "any"), there)
  assert.deepEqual(calls, [{ op: "resolve", target: "scout" }, { op: "resolve", target: "scout" }])
})

test("a known UUID resolves without the laptop, and an unknown one asks the laptop only for any scope", async t => {
  const { state, calls, naming } = await setup(t, "devbox")
  state.owners = 1
  const there = { agentId: U, hostId: beta, host: "beta", name: null }
  state.answer = async () => reply({ state: "resolved", agent: there })
  assert.deepEqual(await naming.resolve(A, "any"), { agentId: A, hostId: own, host: "devbox-7", name: null })
  assert.equal(calls.length, 0)
  await assert.rejects(naming.resolve(U, "local"), rejects("NOT_FOUND", "agent " + U + " is not known on this host"))
  assert.equal(calls.length, 0)
  assert.deepEqual(await naming.resolve(U, "any"), there)
  assert.deepEqual(calls, [{ op: "resolve", target: U }])
  await assert.rejects(naming.resolve("Bad!", "any"), rejects("INVALID", "an agent is a canonical UUID or a name"))
  state.role = "standalone"
  await assert.rejects(naming.resolve(U, "any"), rejects("NOT_FOUND", "agent " + U + " is not known on any host"))
  assert.equal(calls.length, 1)
})

test("the laptop answers a devbox's claims for its own agents and its resolves", async t => {
  const { state, hub, naming } = await setup(t, "hub")
  const claimed = await naming.answerUpward({ op: "claim", agentId: b1, name: "scout" }, beta)
  assert.equal(claimed.ok, true)
  assert.deepEqual(claimed.ok && claimed.result, { state: "claimed", agent: { agentId: b1, hostId: beta, host: "beta", name: "scout" }, confirmed: { hostLabel: "beta", names: [{ agentId: b1, name: "scout" }] } })
  assert.equal(hub.names(beta).get(b1), "scout")
  const resolved = await naming.answerUpward({ op: "resolve", target: "scout" }, gamma)
  assert.deepEqual(resolved.ok && resolved.result, { state: "resolved", agent: { agentId: b1, hostId: beta, host: "beta", name: "scout" } })
  const taken = await naming.answerUpward({ op: "claim", agentId: g1, name: "scout" }, gamma)
  assert.deepEqual(!taken.ok && taken.error, { code: "INVALID", message: "the name scout is taken by agent " + b1.slice(0, 8) + " on beta" })
  for (const payload of [{ op: "drop" }, { op: "claim", agentId: b1 }, { op: "resolve", target: 7 }, null]) {
    const refused = await naming.answerUpward(payload, beta)
    assert.equal(!refused.ok && refused.error.code, "INVALID")
  }
  state.role = "standalone"
  const refused = await naming.answerUpward({ op: "claim", agentId: b1, name: "scout2" }, beta)
  assert.deepEqual(!refused.ok && refused.error, { code: "UNAVAILABLE", message: "this Handler is not the laptop" })
  assert.equal(hub.names(beta).get(b1), "scout")
})

test("resolveStored reads the names files with no Handler", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agency-stored-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  await createNameStore(root).set(A, "scout")
  const address = { agentId: A, hostId: own, host: hostname().split(".")[0], name: "scout" }
  assert.deepEqual(await resolveStored(root, own, "scout"), address)
  assert.deepEqual(await resolveStored(root, own, A), address)
  await assert.rejects(resolveStored(root, own, U), rejects("NOT_FOUND", "agent " + U + " is not known on this host"))
  await createHostRole({ root, enrolled: async () => 0 }).markRelayOwner()
  await assert.rejects(resolveStored(root, own, "scout"), rejects("UNAVAILABLE", NOT_CONNECTED))
})