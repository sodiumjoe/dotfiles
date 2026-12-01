import assert from "node:assert/strict"
import test from "node:test"
import { createPool, POOL_NAME, poolName, poolOrigin, UnreadyBox } from "../src/delegation/pool.js"
import { POOL_NAME as REEXPORTED } from "../src/delegation/coordinator.js"

const HOST_ID = "a".repeat(64)
const status = (hostId = HOST_ID) => JSON.stringify({ protocol: "agency-control/2", ok: true, result: { phase: "ready", hostId } })
const hex = (...values: string[]) => { const queue = [...values]; return () => queue.shift() ?? "0000" }

function harness(options: { listing?: (call: number) => unknown; ssh?: (host: string, call: number) => Promise<string>; run?: (args: string[], timeoutMs: number) => Promise<string>; pre?: unknown } = {}) {
  const calls: Array<{ args: string[]; timeoutMs: number }> = [], enrolled: Array<{ hostId: string; hostname: string }> = [], sshCalls: string[] = []
  let listings = 0, refreshes = 0, clock = 0, creating = false, prechecked = false
  const base = createPool({
    async run(args, timeoutMs) {
      calls.push({ args, timeoutMs })
      if (options.run) return options.run(args, timeoutMs)
      if (creating && !prechecked && args[0] === "remote" && args[1] === "list") { prechecked = true; return JSON.stringify(options.pre ?? []) }
      if (args[0] === "remote" && args[1] === "list") return JSON.stringify(options.listing ? options.listing(listings++) : [])
      return ""
    },
    async ssh(host) { sshCalls.push(host); return options.ssh ? options.ssh(host, sshCalls.length) : status() },
    async enroll(value) { enrolled.push(value) },
    refresh() { refreshes++ },
    async sleep(ms) { clock += ms },
    now: () => clock,
  })
  const pool = { ...base, create: (name: string) => { creating = true; return base.create(name) } }
  return { pool, calls, enrolled, sshCalls, refreshes: () => refreshes, clock: () => clock }
}

test("names a pool box from its origin", () => {
  assert.equal(poolOrigin("climate"), "climate")
  assert.equal(poolName("climate", hex("ab12"), new Set()), "climate-agency-ab12")
  const long = poolOrigin("my  fancy box name with spaces and more words than allowed " + "x".repeat(20))
  assert.ok(long.length <= 32 && /^[A-Za-z0-9_-]+$/.test(long) && !long.startsWith("-") && !long.endsWith("-"), long)
  assert.equal(poolOrigin("a b/c"), "a-b-c")
  assert.equal(poolOrigin(""), "agency")
  assert.equal(poolOrigin("   "), "agency")
  assert.equal(poolOrigin("@#$%"), "agency")
  assert.equal(poolOrigin(null), "agency")
  assert.equal(poolName("climate", hex("ab12", "cd34"), new Set(["climate-agency-ab12"])), "climate-agency-cd34")
  assert.match(poolName("x", () => "ff00", new Set()), POOL_NAME)
  assert.equal(REEXPORTED, POOL_NAME)
})

test("creates, maps SSH, finds and enrolls a box", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  const h = harness({ listing: () => [{ name: "other", host: "other.host", state: "running" }, { name, host: "box.host", state: "running" }] })
  const result = await h.pool.create(name)
  assert.deepEqual(result, { hostId: HOST_ID, hostname: "box.host" })
  assert.deepEqual(h.calls[0]?.args, ["remote", "list", "-a", "--raw"])
  assert.deepEqual(h.calls[1], { args: ["remote", "new", name, "--repo", "mint:master", "--workspace", "pay-server", "--skip-confirm", "--no-open-code", "--notify-on-ready"], timeoutMs: 30 * 60 * 1000 })
  assert.deepEqual(h.calls[2]?.args, ["box", "map-ssh"])
  assert.deepEqual(h.calls[3]?.args, ["remote", "list", "-a", "--raw"])
  assert.deepEqual(h.sshCalls, ["box.host"])
  assert.deepEqual(h.enrolled, [{ hostId: HOST_ID, hostname: "box.host" }])
  assert.equal(h.refreshes(), 1)
})

test("keeps going when map-ssh fails", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  let lists = 0
  const h = harness({ run: async args => { if (args[1] === "map-ssh") throw new Error("\u001b[31mmap-ssh failed\u001b[0m"); return args[1] === "list" ? JSON.stringify(lists++ ? [{ name, host: "box.host" }] : []) : "" } })
  assert.deepEqual(await h.pool.create(name), { hostId: HOST_ID, hostname: "box.host" })
  assert.deepEqual(h.calls.map(call => call.args[1]), ["list", "new", "map-ssh", "list"])
  assert.deepEqual(h.enrolled, [{ hostId: HOST_ID, hostname: "box.host" }])
})

test("waits for the box to be listed and its Handler ready", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  const h = harness({
    listing: call => call < 2 ? [{ name, host: "", state: "creating" }] : [{ name, host: "box.host", state: "running" }],
    ssh: async (_host, call) => { if (call <= 2) throw new Error("connection refused"); return status() },
  })
  await h.pool.create(name)
  assert.equal(h.sshCalls.length, 3)
  assert.equal(h.clock(), 40000)
  assert.equal(h.enrolled.length, 1)
  assert.equal(h.refreshes(), 1)
})

test("rejects a status that is not ready", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  let calls = 0
  const h = harness({
    listing: () => [{ name, host: "box.host" }],
    ssh: async () => ++calls < 2 ? JSON.stringify({ protocol: "agency-control/2", ok: true, result: { phase: "starting", hostId: HOST_ID } }) : status(),
  })
  await h.pool.create(name)
  assert.equal(calls, 2)
})

test("fails with pay's message", { timeout: 5000 }, async () => {
  const noisy = "\u001b[31m" + "x".repeat(3000) + "\u001b[0m real reason \u001b[1;32mhere\u001b[0m"
  const h = harness({ run: async () => { throw new Error(noisy) } })
  await assert.rejects(h.pool.create("climate-agency-ab12"), (error: Error) => {
    assert.ok(!error.message.includes("\u001b"))
    assert.ok(error.message.length <= 2000)
    assert.ok(error.message.endsWith("real reason here"))
    assert.ok(!(error instanceof UnreadyBox))
    return true
  })
  assert.equal(h.enrolled.length, 0)
  assert.equal(h.refreshes(), 0)
})

test("refuses to create a box whose name already exists", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  const h = harness({ pre: [{ name, state: "running" }] })
  await assert.rejects(h.pool.create(name), (error: Error) => !(error instanceof UnreadyBox) && error.message.includes(name) && /already exists/.test(error.message))
  assert.ok(!h.calls.some(call => call.args[1] === "new"))
  assert.equal(h.enrolled.length, 0)
})

test("does not create when the pre-check listing fails", { timeout: 5000 }, async () => {
  const h = harness({ run: async () => { throw new Error("\u001b[31mlisting down\u001b[0m") } })
  await assert.rejects(h.pool.create("climate-agency-ab12"), (error: Error) => !(error instanceof UnreadyBox) && error.message === "listing down")
  assert.ok(!h.calls.some(call => call.args[1] === "new"))
})

test("gives up after 10 minutes", { timeout: 5000 }, async () => {
  const name = "climate-agency-ab12"
  const never = harness({ listing: () => [{ name, host: null }] })
  await assert.rejects(never.pool.create(name), (error: Error) => error instanceof UnreadyBox && /not listed with a host/.test(error.message))
  assert.ok(never.clock() >= 600000 && never.clock() <= 610000)
  const notReady = harness({ listing: () => [{ name, host: "box.host" }], ssh: async () => { throw new Error("Permission denied") } })
  await assert.rejects(notReady.pool.create(name), (error: Error) => error instanceof UnreadyBox && /Permission denied/.test(error.message))
  assert.ok(notReady.clock() >= 600000 && notReady.clock() <= 610000)
  assert.equal(notReady.enrolled.length, 0)
  assert.equal(notReady.refreshes(), 0)
})

test("deletes with --skip-confirm and never --force", { timeout: 5000 }, async () => {
  const h = harness()
  await h.pool.remove("climate-agency-ab12")
  assert.deepEqual(h.calls.map(call => call.args), [["remote", "delete", "climate-agency-ab12", "--skip-confirm"]])
  const failing = harness({ run: async () => { throw new Error("\u001b[31mno such box\u001b[0m") } })
  await assert.rejects(failing.pool.remove("climate-agency-ab12"), (error: Error) => error.message === "no such box")
})

test("enrolls pool boxes left unenrolled", { timeout: 5000 }, async () => {
  const h = harness({
    listing: () => [
      { name: "climate-agency-ab12", host: "a.host" },
      { name: "climate-agency-cd34", host: "b.host" },
      { name: "climate-agency-ef56", host: "" },
      { name: "mine", host: "c.host" },
      { name: "climate-agency-1234", host: "d.host" },
    ],
    ssh: async host => { if (host === "d.host") throw new Error("down"); return status(host === "a.host" ? "b".repeat(64) : HOST_ID) },
  })
  const found = await h.pool.unfinished(new Set(["b.host"]))
  assert.deepEqual(found, [{ name: "climate-agency-ab12", hostId: "b".repeat(64), hostname: "a.host" }])
  assert.deepEqual(h.enrolled, [{ hostId: "b".repeat(64), hostname: "a.host" }])
  assert.deepEqual(h.sshCalls, ["a.host", "d.host"])
  assert.equal(h.refreshes(), 1)
})