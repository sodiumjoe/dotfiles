import assert from "node:assert/strict"
import { mkdtemp, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import type { RosterRow } from "../src/live/roster.js"
import { RequestError } from "../src/live/errors.js"
import { createNameHub, hostLabel, parseAddress, RESERVATION_MS, type IndexAgent } from "../src/names/hub.js"
import { createNameStore } from "../src/names/store.js"

const own = "f".repeat(64), beta = "b".repeat(64), gamma = "c".repeat(64), generation = "00000000-0000-4000-8000-0000000000ff"
const b1 = "b1000000-0000-4000-8000-000000000001", b2 = "b2000000-0000-4000-8000-000000000002", g1 = "c1000000-0000-4000-8000-000000000001"
const L1 = "a1000000-0000-4000-8000-000000000001", L2 = "a2000000-0000-4000-8000-000000000002"
const row = (agentId: string): RosterRow => ({ agentId, backendId: "claude-agent-acp", cwd: "/work", createdAt: "2026-12-11T00:00:00.000Z", title: null, lastActivityAt: null, live: null })
const remote = (hostId: string, name: string, agents: RosterRow[] = [], state: RemoteHost["state"] = "online"): RemoteHost =>
  ({ hostId, hostname: name + ".example", name, state, since: null, handlerGeneration: generation, agents, error: null })
const answer = (...agents: Array<[string, string | null]>) => ({ handlerGeneration: generation, agents: agents.map(([agentId, name]): IndexAgent => ({ agentId, name, live: true })) })
const rejects = (code: string, message: string) => (error: unknown) => error instanceof RequestError && error.code === code && error.message === message

async function setup(t: { after(fn: () => Promise<void>): void }, options: { label?: string; root?: string } = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), "agency-hub-"))
  if (!options.root) t.after(() => rm(root, { recursive: true, force: true }))
  const clock = { now: 1_800_000_000_000 }
  const listed: { hosts: RemoteHost[] } = { hosts: [remote(beta, "beta"), remote(gamma, "gamma")] }
  const local = createNameStore(root)
  const hub = createNameHub({ root, hostId: own, local, hosts: () => listed.hosts, ownLabel: async () => options.label ?? "laptop", now: () => clock.now })
  await hub.load()
  return { root, clock, listed, local, hub }
}

test("hostLabel names the hub laptop, a devbox by its pay name, and a devbox named laptop by its hostname", () => {
  assert.equal(hostLabel({ hostId: own, hostname: "mac.local", name: null }, own), "laptop")
  assert.equal(hostLabel({ hostId: beta, hostname: "qa-1.example", name: "climate" }, own), "climate")
  assert.equal(hostLabel({ hostId: beta, hostname: "qa-1.example", name: "laptop" }, own), "qa-1")
  assert.equal(hostLabel({ hostId: beta, hostname: "qa-1.example", name: null }, own), "qa-1")
})

test("a name taken on any host is refused, and a rename frees the old name at once", async t => {
  const { hub, clock } = await setup(t)
  await hub.record(beta, answer([b1, "hubble"]), clock.now)
  await assert.rejects(hub.claim(gamma, g1, "hubble"), rejects("INVALID", "the name hubble is taken by agent " + b1.slice(0, 8) + " on beta"))
  assert.deepEqual(await hub.claim(beta, b1, "hubble2"), { agentId: b1, hostId: beta, host: "beta", name: "hubble2" })
  assert.deepEqual(await hub.claim(gamma, g1, "hubble"), { agentId: g1, hostId: gamma, host: "gamma", name: "hubble" })
})

test("a reservation survives a reload and holds until the host's index shows it or it expires", async t => {
  const first = await setup(t)
  await first.hub.claim(beta, b1, "scout")
  const { hub, clock } = await setup(t, { root: first.root })
  const taken = rejects("INVALID", "the name scout is taken by agent " + b1.slice(0, 8) + " on beta")
  await assert.rejects(hub.claim(gamma, g1, "scout"), taken)
  await hub.record(beta, answer([b1, null]), clock.now)
  await assert.rejects(hub.claim(gamma, g1, "scout"), taken)
  await hub.record(beta, answer([b1, "scout"]), clock.now)
  assert.deepEqual((await hub.confirmed(beta)).names, [{ agentId: b1, name: "scout" }])
  await hub.claim(beta, b2, "scout2")
  clock.now += RESERVATION_MS + 1
  await hub.record(beta, answer([b1, "scout"]), clock.now)
  assert.deepEqual(await hub.claim(gamma, g1, "scout2"), { agentId: g1, hostId: gamma, host: "gamma", name: "scout2" })
})

test("two hosts holding one name are both unconfirmed and resolving it lists both", async t => {
  const { hub, clock } = await setup(t)
  await hub.record(beta, answer([b1, "dup"], [b2, "solo"]), clock.now)
  await hub.record(gamma, answer([g1, "dup"]), clock.now)
  assert.deepEqual((await hub.confirmed(beta)).names, [{ agentId: b2, name: "solo" }])
  assert.deepEqual(await hub.confirmed(gamma), { hostLabel: "gamma", names: [] })
  await assert.rejects(hub.resolve("dup"), rejects("INVALID", "the name dup is ambiguous: agent " + b1.slice(0, 8) + " on beta, agent " + g1.slice(0, 8) + " on gamma"))
  assert.deepEqual(await hub.resolve("solo"), { agentId: b2, hostId: beta, host: "beta", name: "solo" })
  await assert.rejects(hub.resolve("nobody"), rejects("NOT_FOUND", "no agent is named nobody"))
})

test("an older host is recorded as unsupported, holds no names, and a claim from it marks it supported", async t => {
  const { hub, clock } = await setup(t)
  await hub.record(beta, answer([b1, "old"]), clock.now)
  await hub.record(beta, "unsupported", clock.now)
  assert.equal(hub.supports(beta), false)
  assert.equal(hub.names(beta).size, 0)
  await hub.claim(beta, b1, "x")
  assert.equal(hub.supports(beta), true)
  assert.equal(hub.names(beta).get(b1), "x")
})

test("a child's name is given only to a parent host that reads names", async t => {
  const { hub, clock } = await setup(t)
  const delta = "d".repeat(64), k1 = "e1000000-0000-4000-8000-000000000001"
  await hub.record(beta, answer([k1, "scout"]), clock.now)
  await hub.record(gamma, answer(), clock.now)
  await hub.record(delta, "unsupported", clock.now)
  assert.equal(hub.childName(beta, k1, gamma), "scout")
  assert.equal(hub.childName(beta, k1, own), "scout")
  assert.equal(hub.childName(beta, k1, delta), null)
  assert.equal(hub.childName(beta, b1, gamma), null)
})

test("a UUID of a live agent on an older host reports the older build", async t => {
  const { hub, clock, listed } = await setup(t)
  const older = rejects("UNAVAILABLE", "host gamma runs an older build; update this devbox")
  listed.hosts = [remote(beta, "beta"), remote(gamma, "gamma", [row(g1)])]
  await hub.record(gamma, "unsupported", clock.now)
  await assert.rejects(hub.resolve(g1), older)
  await hub.retain(new Set([beta]))
  listed.hosts = [remote(beta, "beta"), remote(gamma, "gamma", [row(g1)], "outdated")]
  await assert.rejects(hub.resolve(g1), older)
  listed.hosts = [remote(beta, "beta"), remote(gamma, "gamma", [row(g1)])]
  assert.deepEqual(await hub.resolve(g1), { agentId: g1, hostId: gamma, host: "gamma", name: null })
  await assert.rejects(hub.resolve(b1), rejects("NOT_FOUND", "agent " + b1 + " is not known on any host"))
})

test("the hub's own names count for uniqueness and carry its own label", async t => {
  for (const label of ["laptop", "devbox-7"]) {
    const { hub, local } = await setup(t, { label })
    await local.set(L1, "home")
    await assert.rejects(hub.claim(beta, b1, "home"), rejects("INVALID", "the name home is taken by agent " + L1.slice(0, 8) + " on " + label))
    assert.deepEqual(await hub.resolve("home"), { agentId: L1, hostId: own, host: label, name: "home" })
    assert.deepEqual(await hub.claim(own, L2, "den"), { agentId: L2, hostId: own, host: label, name: "den" })
    assert.deepEqual(await local.list(), new Map([[L1, "home"], [L2, "den"]]))
    await assert.rejects(hub.claim(own, L2, "home"), rejects("INVALID", "the name home is taken by agent " + L1.slice(0, 8) + " on " + label))
  }
})

test("parseAddress refuses a malformed address", () => {
  const valid = { agentId: b1, hostId: beta, host: "beta", name: "scout" }
  assert.deepEqual(parseAddress(valid), valid)
  assert.deepEqual(parseAddress({ ...valid, name: null }), { ...valid, name: null })
  const failed = rejects("FAILED", "the laptop sent an invalid reply")
  for (const value of [{ ...valid, agentId: "b1" }, { ...valid, hostId: "b".repeat(63) }, { ...valid, host: "h".repeat(257) }, { ...valid, host: "" }, { ...valid, name: "Scout" }, { ...valid, extra: 1 }, null, [valid]])
    assert.throws(() => parseAddress(value), failed, JSON.stringify(value))
})

test("retain drops the caches of hosts that left, and decorate names remote rows", async t => {
  const { hub, clock, root } = await setup(t)
  await hub.record(beta, answer([b1, "hubble"], [b2, null]), clock.now)
  await hub.record(gamma, answer([g1, "gamma1"]), clock.now)
  const [decorated] = hub.decorate([remote(beta, "beta", [row(b1), row(b2)])])
  assert.deepEqual(decorated!.agents.map(entry => [entry.agentId, entry.name]), [[b1, "hubble"], [b2, null]])
  await hub.retain(new Set([gamma]))
  await assert.rejects(stat(join(root, "names", "hosts", beta + ".json")), { code: "ENOENT" })
  await stat(join(root, "names", "hosts", gamma + ".json"))
  await assert.rejects(hub.resolve(b1), rejects("NOT_FOUND", "agent " + b1 + " is not known on any host"))
  assert.deepEqual(await hub.resolve(g1), { agentId: g1, hostId: gamma, host: "gamma", name: "gamma1" })
})

test("an agent in an online host's live rows but not yet in its index resolves to that host", async t => {
  const { hub, clock, listed } = await setup(t)
  const unknown = (agentId: string) => rejects("NOT_FOUND", "agent " + agentId + " is not known on any host")
  listed.hosts = [remote(beta, "beta", [row(b1), row(b2)]), remote(gamma, "gamma", [row(g1)])]
  assert.deepEqual(await hub.resolve(b2), { agentId: b2, hostId: beta, host: "beta", name: null })
  await hub.record(beta, answer([b1, "hubble"]), clock.now)
  assert.deepEqual(await hub.resolve(b2), { agentId: b2, hostId: beta, host: "beta", name: null })
  assert.deepEqual(await hub.resolve(b1), { agentId: b1, hostId: beta, host: "beta", name: "hubble" })
  assert.deepEqual(await hub.resolve(g1), { agentId: g1, hostId: gamma, host: "gamma", name: null })
  listed.hosts = [remote(beta, "beta", [row(b1), row(b2)], "offline"), remote(gamma, "gamma", [row(g1)], "offline")]
  await assert.rejects(hub.resolve(b2), unknown(b2))
  await assert.rejects(hub.resolve(g1), unknown(g1))
})

test("an index read that changes nothing but its time leaves the cache file alone", async t => {
  const { hub, clock, root } = await setup(t)
  const path = join(root, "names", "hosts", beta + ".json"), old = new Date(1_700_000_000_000)
  const mtime = async () => (await stat(path)).mtimeMs
  await hub.record(beta, answer([b1, "hubble"]), clock.now)
  await utimes(path, old, old)
  clock.now += 60000
  await hub.record(beta, answer([b1, "hubble"]), clock.now)
  assert.equal(await mtime(), old.getTime())
  await hub.record(beta, answer([b1, "hubble"], [b2, null]), clock.now)
  assert.notEqual(await mtime(), old.getTime())
  await hub.record(gamma, "unsupported", clock.now)
  const gammaPath = join(root, "names", "hosts", gamma + ".json")
  await utimes(gammaPath, old, old)
  await hub.record(gamma, "unsupported", clock.now + 60000)
  assert.equal((await stat(gammaPath)).mtimeMs, old.getTime())
})