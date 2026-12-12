import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JsonObject } from "../src/agent/session-config.js"
import type { RemoteHost } from "../src/hosts/remote-rosters.js"
import type { RosterRow } from "../src/live/roster.js"
import { RequestError } from "../src/live/errors.js"
import { createNameHub } from "../src/names/hub.js"
import { createNameStore } from "../src/names/store.js"
import { createLaptopNames, createNameSync, parseIndexAnswer } from "../src/names/index-read.js"

const own = "f".repeat(64), beta = "b".repeat(64), gamma = "c".repeat(64), delta = "d".repeat(64), generation = "00000000-0000-4000-8000-0000000000ff"
const b1 = "b1000000-0000-4000-8000-000000000001", g1 = "c1000000-0000-4000-8000-000000000001"
const row = (agentId: string): RosterRow => ({ agentId, backendId: "claude-agent-acp", cwd: "/work", createdAt: "2026-12-11T00:00:00.000Z", title: null, lastActivityAt: null, live: null })
const host = (hostId: string, name: string, state: RemoteHost["state"] = "online", agents: RosterRow[] = []): RemoteHost =>
  ({ hostId, hostname: name + ".example", name, state, since: null, handlerGeneration: generation, agents, error: null })
const index = (...agents: Array<[string, string | null]>): JsonObject => ({ state: "index", handlerGeneration: generation, agents: agents.map(([agentId, name]) => ({ agentId, name, live: true })) })

async function hubOn(t: { after(fn: () => Promise<void>): void }, hosts: () => RemoteHost[]) {
  const root = await mkdtemp(join(tmpdir(), "agency-sync-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const hub = createNameHub({ root, hostId: own, local: createNameStore(root), hosts, ownLabel: async () => "laptop" })
  await hub.load()
  return hub
}

test("the laptop's name wiring gives a child's name for a parent host that reads names", async t => {
  const hosts = [host(beta, "beta", "online", [row(b1)])]
  const hub = await hubOn(t, () => hosts)
  const names = createLaptopNames({ hub, remotes: () => hosts, inventory: { list: async () => [{ hostId: beta, hostname: "beta.example" }] }, request: async () => index([b1, "scout"]) })
  names.changed(beta)
  await names.settled()
  assert.equal(names.childName(beta, b1, own), "scout")
  assert.equal(names.childName(beta, b1, delta), null)
})

test("parseIndexAnswer accepts a well-formed answer and rejects bad names, IDs and flags", () => {
  const generation = randomUUID(), agentId = randomUUID()
  const answer = { state: "index", handlerGeneration: generation, agents: [{ agentId, name: "scout", live: true }, { agentId: randomUUID(), name: null, live: false }] }
  assert.deepEqual(parseIndexAnswer(answer), { handlerGeneration: generation, agents: answer.agents })
  const bad = (change: (value: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(answer)) as Record<string, unknown>
    change(copy)
    assert.throws(() => parseIndexAnswer(copy as never), { message: "INVALID_HOST_REPLY" })
  }
  const first = (value: Record<string, unknown>) => (value.agents as Array<Record<string, unknown>>)[0]!
  bad(value => { first(value).name = "Bad" })
  bad(value => { first(value).agentId = "x" })
  bad(value => { first(value).live = "yes" })
  bad(value => { first(value).extra = 1 })
  bad(value => { first(value).name = "x"; (value.agents as Array<Record<string, unknown>>)[1]!.agentId = first(value).agentId })
  bad(value => { delete value.handlerGeneration })
  bad(value => { value.state = "agents" })
})

test("the laptop reads each online host's index, sends its last confirmation, and records an older host as unsupported", async t => {
  const hosts = [host(beta, "beta"), host(gamma, "gamma", "online", [row(g1)]), host(delta, "delta", "offline")]
  const hub = await hubOn(t, () => hosts), calls: Array<[string, JsonObject]> = [], events: Array<{ type: string } & Record<string, unknown>> = []
  const sync = createNameSync({ hub, hosts: () => hosts, enrolled: async () => [beta, gamma, delta], log: event => { events.push(event) }, request: async (hostId, payload) => {
    calls.push([hostId, payload])
    if (hostId === gamma) throw new Error("UNSUPPORTED_CAPABILITY")
    return index([b1, "scout"])
  } })
  sync.tick()
  await sync.settled()
  assert.equal(hub.names(beta).get(b1), "scout")
  assert.equal(hub.supports(gamma), false)
  await assert.rejects(hub.resolve(g1), (error: unknown) => error instanceof RequestError && error.code === "UNAVAILABLE" && error.message === "host gamma runs an older build; update this devbox")
  assert.deepEqual(events, [])
  assert.ok(!calls.some(([hostId]) => hostId === delta))
  sync.tick()
  await sync.settled()
  const sent = calls.filter(([hostId]) => hostId === beta).map(([, payload]) => payload)
  assert.deepEqual(sent, [{ op: "index", confirmed: { hostLabel: "beta", names: [] } }, { op: "index", confirmed: { hostLabel: "beta", names: [{ agentId: b1, name: "scout" }] } }])
})

test("a change during a read reads the host once more, and a failed read keeps the last answer", async t => {
  const hosts = [host(beta, "beta")], events: Array<{ type: string } & Record<string, unknown>> = []
  const hub = await hubOn(t, () => hosts)
  let release!: () => void, reads = 0, fail = false
  const held = new Promise<void>(resolve => { release = resolve })
  const sync = createNameSync({ hub, hosts: () => hosts, enrolled: async () => [beta], log: event => { events.push(event) }, request: async () => {
    reads++
    if (fail) throw new RequestError("FAILED", "the index read failed")
    await held
    return index([b1, "scout"])
  } })
  sync.changed(beta)
  while (reads === 0) await new Promise(resolve => setImmediate(resolve))
  sync.changed(beta)
  sync.changed(beta)
  sync.changed(beta)
  assert.equal(reads, 1)
  release()
  await sync.settled()
  assert.equal(reads, 2)
  assert.equal(hub.names(beta).get(b1), "scout")
  fail = true
  sync.changed(beta)
  await sync.settled()
  assert.equal(reads, 3)
  assert.deepEqual([...hub.names(beta)], [[b1, "scout"]])
  assert.deepEqual(events.map(event => [event.type, event.hostId]), [["names_index_failed", beta]])
})

test("a host that left the inventory loses its cached names on the minute check", async t => {
  const hosts = [host(beta, "beta")], calls: string[] = []
  let enrolled = [beta]
  const hub = await hubOn(t, () => hosts)
  const sync = createNameSync({ hub, hosts: () => hosts, enrolled: async () => enrolled, request: async hostId => { calls.push(hostId); return index([b1, "scout"]) } })
  sync.tick()
  await sync.settled()
  assert.equal(hub.names(beta).get(b1), "scout")
  enrolled = []
  sync.tick()
  await sync.settled()
  assert.equal(hub.names(beta).size, 0)
  assert.deepEqual(calls, [beta])
})

test("the laptop's name wiring reads on a change, retains on forget, and names remote rows", async t => {
  const hosts = [host(beta, "beta", "online", [row(b1)])], calls: string[] = []
  let enrollments = [{ hostId: beta, hostname: "beta.example" }]
  const hub = await hubOn(t, () => hosts)
  const names = createLaptopNames({ hub, remotes: () => hosts, inventory: { list: async () => enrollments }, request: async hostId => { calls.push(hostId); return index([b1, "scout"]) } })
  names.changed(beta)
  await names.settled()
  assert.equal(names.remotes()[0]!.agents[0]!.name, "scout")
  enrollments = []
  await names.forgotten()
  assert.equal(hub.names(beta).size, 0)
  names.tick()
  await names.settled()
  assert.deepEqual(calls, [beta])
})

test("an index read that finishes after its host is forgotten records nothing", async t => {
  const hosts = [host(beta, "beta", "online", [row(b1)])]
  let enrollments = [{ hostId: beta, hostname: "beta.example" }], release!: () => void, reads = 0
  const held = new Promise<void>(resolve => { release = resolve })
  const hub = await hubOn(t, () => hosts)
  const names = createLaptopNames({ hub, remotes: () => hosts, inventory: { list: async () => enrollments }, request: async () => { reads++; await held; return index([b1, "scout"]) } })
  names.changed(beta)
  while (reads === 0) await new Promise(resolve => setImmediate(resolve))
  enrollments = []
  await names.forgotten()
  release()
  await names.settled()
  assert.equal(hub.names(beta).size, 0)
  assert.equal(hub.supports(beta), false)
})