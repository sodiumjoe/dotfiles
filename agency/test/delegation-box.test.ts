import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { fixtureBridgeSpawner } from "./fixtures/fixture-bridge.js"
import { delay, until } from "./control-support.js"
import { liveHandlerFixture } from "./live-support.js"
import { connectBridge } from "../src/bridge/ssh.js"
import { normalizeRemote } from "../src/delegation/checkout.js"
import { createBox } from "../src/delegation/box.js"
import { createOutboxStore, type Outbox, type OutboxStore } from "../src/delegation/outbox.js"
import { createConversation } from "../src/agent/conversation.js"
import { unwrapReply } from "../src/delegation/reply.js"
import { RequestError } from "../src/live/errors.js"

Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" })
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim()
async function repos(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agency-box-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const origin = join(root, "origin.git"), work = join(root, "src", "mint")
  git(root, "init", "-q", "--bare", origin)
  git(root, "clone", "-q", origin, work)
  await writeFile(join(work, "a.txt"), "one"); git(work, "add", "a.txt"); git(work, "commit", "-qm", "one"); git(work, "push", "-q", "origin", "HEAD:master")
  const first = git(work, "rev-parse", "HEAD")
  await writeFile(join(work, "a.txt"), "two"); git(work, "commit", "-qam", "two"); git(work, "push", "-q", "origin", "HEAD:feature")
  git(work, "reset", "-q", "--hard", first)
  return { root, origin, work, first }
}

async function connect(t: import("node:test").TestContext, f: Awaited<ReturnType<typeof liveHandlerFixture>>) {
  const record = await f.handler(), hostId = f.paths.hostKey, spawnBridge = await fixtureBridgeSpawner()
  const transport = await connectBridge({ hostId, hostname: "fixture" }, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"], processFactory: () => spawnBridge(process.execPath, [fileURLToPath(new URL("./fixtures/runtime-remote.js", import.meta.url)), JSON.stringify({ root: f.paths.runtimeRoot, hostId, handlerGeneration: record.generation })], { stdio: ["pipe", "pipe", "pipe"] }) })
  t.after(() => transport.close())
  return transport
}

async function box(t: import("node:test").TestContext) {
  const repo = await repos(t), f = await liveHandlerFixture(t, { delegationRoots: [join(repo.root, "src", "*")] })
  let transport = await connect(t, f)
  const call = async (op: string, payload: Record<string, unknown> = {}) => unwrapReply(await transport.request("live-request", { op, ...payload }, { timeoutMs: 10000 }))
  const children = async () => (await call("children")).children as Array<Outbox & { live: { activity: string } | null; moved: boolean }>
  const start = (childId: string, extra: Record<string, unknown> = {}) => call("child-start", { childId, parent: { hostId: "laptop", agentId: randomUUID() }, depth: 0, task: "do the work", ref: "feature", remote: normalizeRemote(repo.origin), path: ".", ...extra })
  const failure = async (operation: Promise<unknown>) => { try { await operation } catch (error) { if (error instanceof RequestError) return { code: error.code, message: error.message }; throw error } throw new Error("expected failure") }
  const answered = async (count: number) => until(async () => { const [child] = await children(); return child && child.entries.filter(entry => entry.state === "answer").length >= count ? child : undefined }, 15000)
  return { repo, f, call, children, start, failure, answered, reconnect: async () => { transport = await connect(t, f) } }
}

test("a started child runs in the checkout at the ref, and its first answer lands in its outbox", { timeout: 90000 }, async t => {
  const { repo, f, call, children, start, failure } = await box(t), childId = randomUUID()
  const started = Date.now()
  assert.deepEqual(await start(childId), { state: "accepted", childId })
  assert.ok(Date.now() - started < 2000)
  const child = await until(async () => (await children())[0]?.entries.find(entry => entry.state === "answer") ? (await children())[0] : undefined, 15000)
  assert.equal(child.entries[0]!.text, "answer:do the work")
  const row = (await f.agents()).find(value => value.agentId === childId)
  assert.equal(row?.cwd, repo.work)
  assert.equal(git(repo.work, "rev-parse", "HEAD"), git(repo.origin, "rev-parse", "feature"))
  const busy = await failure(start(randomUUID()))
  assert.equal(busy.code, "BUSY")
  assert.match(busy.message, /already running a child/)
  assert.equal((await call("children")).state, "children")
  await f.verifyZeroSurvivors()
})

test("a missing repository is a failure answer and frees the box", { timeout: 90000 }, async t => {
  const { f, children, start } = await box(t)
  const childId = randomUUID()
  await start(childId, { remote: "example.com/none" })
  const child = await until(async () => { const [value] = await children(); return value?.entries.some(entry => entry.state === "failed") ? value : undefined }, 15000)
  assert.ok(child.entries[0]!.text.includes("no checkout"))
  assert.equal(child.stopped, true)
  assert.deepEqual(await start(randomUUID()), { state: "accepted", childId: (await children()).find(value => !value.stopped)!.childId })
  await f.verifyZeroSurvivors()
})

test("a follow-up adds a second answer, a busy child refuses one, and stop then mark empties the outbox", { timeout: 90000 }, async t => {
  const { f, call, children, start, failure, answered } = await box(t), childId = randomUUID()
  await start(childId)
  await answered(1)
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  assert.deepEqual(await call("child-ask", { childId, text: "held" }), { state: "accepted" })
  await until(async () => (await f.providerRequests()).some(frame => JSON.stringify(frame).includes("held")) ? true : undefined, 15000)
  const busy = await failure(call("child-ask", { childId, text: "more" }))
  assert.equal(busy.code, "BUSY")
  assert.match(busy.message, /busy/)
  await f.releasePrompts()
  const child = await answered(2)
  assert.deepEqual(await call("child-stop", { childId }), { state: "stopped" })
  assert.deepEqual(await call("child-mark", { childId, submissionIds: child.entries.map(entry => entry.submissionId) }), { state: "marked" })
  assert.deepEqual(await children(), [])
  await f.verifyZeroSurvivors()
})

test("deliver submits once into an idle parent, refuses a busy one with BUSY, and recognizes a repeat", { timeout: 90000 }, async t => {
  const { f, call, failure } = await box(t), parent = await f.start()
  const request = { parentAgentId: parent.agentId, childId: randomUUID(), submissionId: randomUUID(), label: "[child]", text: "the answer" }
  assert.deepEqual(await call("deliver", request), { state: "delivered" })
  assert.deepEqual(await call("deliver", request), { state: "delivered" })
  const excerpt = await f.excerpt(parent.agentId) as { turns: Array<{ role: string; text: string }> }
  assert.deepEqual(excerpt.turns.filter(turn => turn.role === "user"), [{ role: "user", text: "[child] the answer" }])
  await until(async () => (await f.agents()).find(row => row.agentId === parent.agentId)?.live?.activity === "idle" ? true : undefined, 15000)
  const held = f.prompt(parent.agentId, "held")
  await until(async () => (await f.providerRequests()).some(frame => JSON.stringify(frame).includes("held")) ? true : undefined, 15000)
  const refused = await failure(call("deliver", { ...request, childId: randomUUID(), submissionId: randomUUID() }))
  assert.equal(refused.code, "BUSY")
  assert.match(refused.message, /is busy/)
  await f.releasePrompts()
  await held
  await f.verifyZeroSurvivors()
})

test("a deliver label longer than 1024 bytes is rejected", { timeout: 90000 }, async t => {
  const { f, call, failure } = await box(t), parent = await f.start()
  const refused = await failure(call("deliver", { parentAgentId: parent.agentId, childId: randomUUID(), submissionId: randomUUID(), label: "x".repeat(1025), text: "the answer" }))
  assert.equal(refused.code, "INVALID")
  await f.verifyZeroSurvivors()
})

test("a delivery to a parent that was never indexed replies gone", { timeout: 90000 }, async t => {
  const { f, call } = await box(t), parent = await f.start()
  await f.stop(parent.agentId)
  assert.deepEqual(await call("deliver", { parentAgentId: parent.agentId, childId: randomUUID(), submissionId: randomUUID(), label: "[child]", text: "the answer" }), { state: "gone" })
  await f.verifyZeroSurvivors()
})

test("a delivery to a stopped, indexed parent is not found", { timeout: 90000 }, async t => {
  const { f, call, failure } = await box(t), parent = await f.start()
  await f.prompt(parent.agentId, "hello")
  await f.stop(parent.agentId)
  const refused = await failure(call("deliver", { parentAgentId: parent.agentId, childId: randomUUID(), submissionId: randomUUID(), label: "[child]", text: "the answer" }))
  assert.equal(refused.code, "NOT_FOUND")
  await f.verifyZeroSurvivors()
})

test("the startup sweep turns an open turn of a child that is not live into an interrupted entry", { timeout: 90000 }, async t => {
  const { f, children, reconnect } = await box(t), childId = randomUUID(), turn = randomUUID()
  const outbox = createOutboxStore(f.paths.persistentRoot)
  await outbox.create({ childId, parent: { hostId: "laptop", agentId: randomUUID() }, depth: 0, ref: "feature" })
  await outbox.update(childId, value => { value.open = turn })
  await f.stopHandler()
  await f.restart()
  await reconnect()
  const child = await until(async () => { const [value] = await children(); return value?.stopped ? value : undefined }, 15000)
  assert.equal(child.entries.length, 1)
  assert.equal(child.entries[0]!.state, "interrupted")
  assert.equal(child.entries[0]!.submissionId, turn)
  assert.equal(child.open, null)
  await f.verifyZeroSurvivors()
})

test("a child stop replies at once and the agent stops in the background", { timeout: 90000 }, async t => {
  const { f, call, children, start, answered } = await box(t), childId = randomUUID()
  await start(childId)
  await answered(1)
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  await call("child-ask", { childId, text: "held" })
  await until(async () => (await f.providerRequests()).some(frame => JSON.stringify(frame).includes("held")) ? true : undefined, 15000)
  const began = Date.now()
  assert.deepEqual(await call("child-stop", { childId }), { state: "stopped" })
  assert.ok(Date.now() - began < 2000)
  assert.equal((await children())[0]?.stopped, true)
  assert.ok((await f.agents()).find(row => row.agentId === childId)?.live)
  await f.releasePrompts()
  await until(async () => (await f.agents()).find(row => row.agentId === childId)?.live ? undefined : true, 15000)
  await f.verifyZeroSurvivors()
})

test("a child whose agent stops on its own is marked stopped, with its open turn interrupted, and the box takes a new child", { timeout: 90000 }, async t => {
  const { f, call, children, start, answered } = await box(t), childId = randomUUID()
  await start(childId)
  await answered(1)
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  await call("child-ask", { childId, text: "held" })
  await until(async () => (await f.providerRequests()).some(frame => JSON.stringify(frame).includes("held")) ? true : undefined, 15000)
  const open = await until(async () => (await children())[0]?.open ?? undefined, 15000)
  const stopping = f.stop(childId)
  await f.releasePrompts()
  await stopping
  const child = await until(async () => { const [value] = await children(); return value?.stopped ? value : undefined }, 15000)
  assert.equal(child.open, null)
  assert.equal(child.entries.filter(entry => entry.submissionId === open).length, 1)
  assert.equal(child.entries.some(entry => entry.text === "the child agent exited"), false)
  const next = randomUUID()
  assert.deepEqual(await start(next), { state: "accepted", childId: next })
  await f.verifyZeroSurvivors()
})

test("a child carried across a Handler handoff is not marked stopped", { timeout: 90000 }, async t => {
  const { f, children, start, answered, reconnect } = await box(t), childId = randomUUID()
  await start(childId)
  await answered(1)
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  assert.equal((await f.handoff()).ok, true)
  const outbox = createOutboxStore(f.paths.persistentRoot)
  assert.equal((await outbox.read(childId))?.stopped, false)
  await f.restart()
  await reconnect()
  assert.deepEqual((await f.settledHandoff()).failed, [])
  const child = await until(async () => { const [value] = await children(); return value?.live?.activity === "idle" ? value : undefined }, 15000)
  assert.equal(child.stopped, false)
  assert.deepEqual(child.entries.map(entry => entry.state), ["answer"])
  await f.verifyZeroSurvivors()
})

test("a path outside the checkout is refused before the checkout is stashed or switched", { timeout: 90000 }, async t => {
  const { repo, children, start } = await box(t), childId = randomUUID()
  await writeFile(join(repo.work, "dirty.txt"), "local")
  const head = git(repo.work, "rev-parse", "HEAD")
  await start(childId, { path: "../outside" })
  const child = await until(async () => { const [value] = await children(); return value?.entries.some(entry => entry.state === "failed") ? value : undefined }, 15000)
  assert.match(child.entries[0]!.text, /invalid path: \.\.\/outside/)
  assert.doesNotMatch(child.entries[0]!.text, /stashed/)
  assert.equal(git(repo.work, "stash", "list"), "")
  assert.equal(git(repo.work, "rev-parse", "HEAD"), head)
  assert.equal(git(repo.work, "status", "--porcelain"), "?? dirty.txt")
})

test("a directory named ..config is a valid path", { timeout: 90000 }, async t => {
  const { repo, f, children, start, answered } = await box(t), childId = randomUUID()
  await mkdir(join(repo.work, "..config"))
  await writeFile(join(repo.work, "..config", "x.txt"), "x")
  git(repo.work, "add", "."); git(repo.work, "commit", "-qm", "dots"); git(repo.work, "push", "-q", "origin", "HEAD:dots")
  git(repo.work, "reset", "-q", "--hard", repo.first)
  await start(childId, { ref: "dots", path: "..config" })
  await answered(1)
  assert.equal((await f.agents()).find(value => value.agentId === childId)?.cwd, join(repo.work, "..config"))
  assert.equal((await children())[0]!.entries.some(entry => entry.state === "failed"), false)
  await f.verifyZeroSurvivors()
})

test("a path that leaves the checkout through a symlink is refused after the checkout, with the stash note", { timeout: 90000 }, async t => {
  const { repo, children, start } = await box(t), childId = randomUUID()
  await mkdir(join(repo.root, "outside"))
  await symlink(join(repo.root, "outside"), join(repo.work, "link"))
  git(repo.work, "add", "link"); git(repo.work, "commit", "-qm", "link"); git(repo.work, "push", "-q", "origin", "HEAD:linked")
  git(repo.work, "reset", "-q", "--hard", repo.first)
  await writeFile(join(repo.work, "dirty.txt"), "local")
  await start(childId, { ref: "linked", path: "link" })
  const child = await until(async () => { const [value] = await children(); return value?.entries.some(entry => entry.state === "failed") ? value : undefined }, 15000)
  assert.match(child.entries[0]!.text, /invalid path: link/)
  assert.ok(child.entries[0]!.text.includes('local changes were stashed as "agency child ' + childId + '"'))
  assert.match(git(repo.work, "stash", "list"), /agency child/)
})

test("a follow-up is refused while another submission to the same child is still being accepted", { timeout: 5000 }, async () => {
  const childId = randomUUID(), agent = { agentId: childId, phase: "ready", tuple: { providerGeneration: "g" }, running: new Set<string>(), conversation: { observe: () => ({ snapshot: { events: [], currentTurn: null }, close() {} }) } }
  let release!: () => void, submitted = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const stored = { stopped: false, open: null, entries: [] }
  const outbox = { read: async () => { await gate; return stored }, update: async () => null, append: async () => null, list: async () => ({ outboxes: [], unreadable: 0 }), create: async () => stored, flushed: async () => undefined }
  const core = { liveAgents: () => [agent], liveRows: () => [{ agentId: childId, live: { activity: "idle" } }], submitAcp: async () => { submitted++ } }
  const instance = createBox({ core: core as never, outbox: outbox as never, environment: () => ({}) as never, defaultBackend: async () => "codex-acp", changed: () => undefined })
  const first = instance.ask(childId, "one"), second = instance.ask(childId, "two")
  await assert.rejects(second, (error: unknown) => error instanceof RequestError && error.code === "BUSY")
  release()
  assert.deepEqual(await first, { state: "accepted" })
  assert.equal(submitted, 1)
  assert.deepEqual(await instance.ask(childId, "three"), { state: "accepted" })
  assert.equal(submitted, 2)
})

test("a start is refused with BUSY while the outbox has an unreadable file", { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agency-box-")), outbox = createOutboxStore(root)
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "children"), { recursive: true })
  await writeFile(join(root, "children", randomUUID() + ".json"), "{")
  let launched = 0
  const core = { liveAgents: () => [], liveRows: () => [], launch: async () => { launched++; throw new Error("unexpected launch") } }
  const instance = createBox({ core: core as never, outbox, environment: () => ({}) as never, defaultBackend: async () => "codex-acp", changed: () => undefined })
  const childId = randomUUID()
  await assert.rejects(instance.start({ childId, parent: { hostId: "laptop", agentId: randomUUID() }, depth: 0, task: "do the work", ref: "master", remote: "example.com/mint", path: "." }), (error: unknown) => error instanceof RequestError && error.code === "BUSY")
  assert.equal(await outbox.read(childId), null)
  assert.equal(launched, 0)
  assert.equal((await outbox.list()).unreadable, 1)
})

test("a recorder is reattached to a child after a Handler handoff", { timeout: 90000 }, async t => {
  const { f, children, start, answered, reconnect } = await box(t), childId = randomUUID()
  await start(childId)
  await answered(1)
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  assert.equal((await f.handoff()).ok, true)
  await f.restart()
  await reconnect()
  assert.deepEqual((await f.settledHandoff()).failed, [])
  await until(async () => (await children())[0]?.live?.activity === "idle" ? true : undefined, 15000)
  await f.prompt(childId, "later")
  const child = await answered(2)
  assert.deepEqual(child.entries.map(entry => [entry.state, entry.text]), [["answer", "answer:do the work"], ["answer", "answer:later"]])
  assert.equal(child.stopped, false)
  await f.verifyZeroSurvivors()
})

const parent = { hostId: "laptop", agentId: randomUUID() }
type FakeAgent = { agentId: string; phase: string; tuple: { agentId: string; handlerGeneration: string; providerGeneration: string }; running: Set<string>; conversation: ReturnType<typeof createConversation> }
const fakeAgent = (agentId: string): FakeAgent => {
  const tuple = { agentId, handlerGeneration: randomUUID(), providerGeneration: randomUUID() }
  return { agentId, phase: "ready", tuple, running: new Set(), conversation: createConversation(tuple) }
}
async function fake(t: import("node:test").TestContext, options: { launches?: Array<Record<string, unknown>>; rejectLaunch?: Error; defaultBackend?: string; roots?: string[]; wrap?(store: OutboxStore, scanned: (count?: number) => Promise<void>): OutboxStore; launch?(agentId: string): FakeAgent; submit?(): Promise<void>; log?(event: { type: string } & Record<string, unknown>): void } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agency-box-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createOutboxStore(root), past = createOutboxStore(root, () => new Date(Date.now() - 60000))
  const agents: FakeAgent[] = [], state = { pending: [] as string[], scans: 0 }
  const scanned = async (count = 3) => { const target = state.scans + count; await until(async () => state.scans >= target ? true : undefined) }
  const core = {
    liveAgents: () => agents,
    liveRows: () => agents.map(agent => ({ agentId: agent.agentId, live: { activity: "idle" } })),
    handoffStatus: () => state.pending.length ? { fromGeneration: "older", agents: state.pending, pending: state.pending, failed: [] } : null,
    changed: async () => { state.scans++; await delay(10); return String(state.scans) },
    launch: async (request: { agentId: string }) => { options.launches?.push(request); if (options.rejectLaunch) throw options.rejectLaunch; const agent = (options.launch ?? fakeAgent)(request.agentId); agents.push(agent); return { ready: Promise.resolve(agent) } },
    stop: async (agentId: string) => { agents.splice(0, agents.length, ...agents.filter(agent => agent.agentId !== agentId)); await scanned() },
    submitAcp: async () => { await options.submit?.() },
  }
  const instance = createBox({ core: core as never, outbox: options.wrap ? options.wrap(store, scanned) : store, roots: options.roots ?? [], environment: () => ({}) as never, defaultBackend: async () => (options.defaultBackend ?? "codex-acp") as never, changed: () => undefined, ...(options.log ? { log: options.log } : {}) })
  const watching = () => { const stop = instance.watch(); t.after(stop) }
  const request = (childId: string, extra: Record<string, unknown> = {}) => ({ childId, parent, depth: 0, task: "do the work", ref: "master", remote: "example.com/none", path: ".", ...extra })
  const settled = (childId: string) => until(async () => { const value = await store.read(childId); return value?.stopped ? value : undefined })
  return { store, past, agents, state, scanned, instance, watching, request, settled }
}
const summary = (value: Outbox) => value.entries.map(entry => [entry.state, entry.failure, entry.text])

test("a child left without an agent after an aborted handoff is marked exited", { timeout: 10000 }, async t => {
  const { store, instance, watching, settled } = await fake(t), childId = randomUUID()
  await store.create({ childId, parent, depth: 0, ref: "master" })
  watching()
  await instance.sweep()
  assert.deepEqual(summary(await settled(childId)), [["failed", "EXITED", "the child agent exited"]])
})

test("an idle live child is not marked exited by the scan", { timeout: 10000 }, async t => {
  const { store, agents, instance, watching, scanned } = await fake(t), childId = randomUUID()
  agents.push(fakeAgent(childId))
  await store.create({ childId, parent, depth: 0, ref: "master" })
  watching()
  await instance.sweep()
  await scanned(5)
  await store.flushed()
  const value = await store.read(childId)
  assert.equal(value?.stopped, false)
  assert.deepEqual(value?.entries, [])
})

test("a start racing a scan is not marked exited", { timeout: 10000 }, async t => {
  const { instance, watching, request, settled } = await fake(t, { wrap: (store, scanned) => ({ ...store, create: async value => { const created = await store.create(value); await scanned(); return created } }) }), childId = randomUUID()
  watching()
  await instance.sweep()
  await instance.start(request(childId))
  const value = await settled(childId)
  assert.deepEqual(value.entries.map(entry => entry.failure), ["START_FAILED"])
  assert.match(value.entries[0]!.text, /no checkout/)
})

test("no child is marked exited before the startup sweep finishes", { timeout: 10000 }, async t => {
  const { store, state, instance, watching, scanned, settled } = await fake(t), childId = randomUUID()
  state.pending = [randomUUID()]
  await store.create({ childId, parent, depth: 0, ref: "master" })
  watching()
  const sweeping = instance.sweep()
  await scanned(5)
  await store.flushed()
  assert.equal((await store.read(childId))?.stopped, false)
  state.pending = []
  await sweeping
  assert.deepEqual(summary(await settled(childId)), [["failed", "EXITED", "the child agent exited"]])
})

test("a failed outbox write in the sweep still enables the exited scan and is logged", { timeout: 10000 }, async t => {
  const events: Array<{ type: string } & Record<string, unknown>> = []
  let failed = false
  const { past, instance, watching, settled } = await fake(t, { log: event => { events.push(event) }, wrap: store => ({ ...store, append: async (...args) => { if (!failed) { failed = true; throw new Error("disk full") } return store.append(...args) } }) }), childId = randomUUID()
  await past.create({ childId, parent, depth: 0, ref: "master" })
  watching()
  await instance.sweep()
  assert.equal(failed, true)
  assert.deepEqual(events.map(event => [event.type, event.message]), [["child_sweep_failed", "Error: disk full"]])
  assert.deepEqual(summary(await settled(childId)), [["failed", "EXITED", "the child agent exited"]])
})

test("a start that fails after the agent is ready leaves one failure entry", { timeout: 30000 }, async t => {
  const repo = await repos(t)
  const { instance, watching, request, settled } = await fake(t, { roots: [join(repo.root, "src", "*")], submit: async () => { throw new Error("prompt refused") } }), childId = randomUUID()
  watching()
  await instance.sweep()
  await instance.start(request(childId, { remote: normalizeRemote(repo.origin), ref: "feature" }))
  const value = await settled(childId)
  await delay(100)
  assert.deepEqual(summary((await instance.children()).children.find(item => item.childId === childId)!), [["failed", "START_FAILED", "prompt refused"]])
  assert.equal(value.entries.length, 1)
})

test("the sweep records START_FAILED for an outbox without entries", { timeout: 10000 }, async t => {
  const { store, past, instance, settled } = await fake(t), childId = randomUUID()
  await past.create({ childId, parent, depth: 0, ref: "master" })
  await instance.sweep()
  assert.deepEqual(summary(await settled(childId)), [["failed", "START_FAILED", "the box's Handler restarted before the child started"]])
  assert.equal((await store.read(childId))?.open, null)
})

test("a repeated start for the same child is accepted once", { timeout: 10000 }, async t => {
  let created = 0
  const { instance, request, settled } = await fake(t, { wrap: store => ({ ...store, create: value => { created++; return store.create(value) } }) }), childId = randomUUID()
  await instance.sweep()
  assert.deepEqual(await instance.start(request(childId)), { state: "accepted", childId })
  await settled(childId)
  assert.deepEqual(await instance.start(request(childId)), { state: "accepted", childId })
  await delay(100)
  assert.equal(created, 1)
  assert.equal((await settled(childId)).entries.length, 1)
})

test("a start applies a requested mode, applies an inherited mode only on the parent's backend, and records the source", { timeout: 60000 }, async t => {
  const repo = await repos(t), launches: Array<Record<string, unknown>> = []
  const { store, instance, watching, request } = await fake(t, { roots: [join(repo.root, "src", "*")], launches, defaultBackend: "claude-agent-acp" })
  watching()
  await instance.sweep()
  const run = async (extra: Record<string, unknown>) => {
    const childId = randomUUID(), before = launches.length
    await instance.start(request(childId, { remote: normalizeRemote(repo.origin), ref: "feature", ...extra }))
    await until(async () => launches.length > before ? true : undefined)
    const value = await store.read(childId)
    await instance.stop(childId)
    return { launched: launches.at(-1)!, mode: value?.mode, modeSource: value?.modeSource }
  }
  const requested = await run({ mode: "plan" })
  assert.deepEqual([requested.launched.mode, requested.mode, requested.modeSource], ["plan", "plan", "requested"])
  const inherited = await run({ inherit: { backendId: "claude-agent-acp", mode: "acceptEdits" } })
  assert.deepEqual([inherited.launched.mode, inherited.mode, inherited.modeSource], ["acceptEdits", "acceptEdits", "inherited"])
  const elsewhere = await run({ backendId: "codex-acp", inherit: { backendId: "claude-agent-acp", mode: "acceptEdits" } })
  assert.equal(Object.hasOwn(elsewhere.launched, "mode"), false)
  assert.deepEqual([elsewhere.mode, elsewhere.modeSource], [null, "default"])
  assert.equal(elsewhere.launched.backendId, "codex-acp")
  assert.equal((await instance.children()).modes, true)
})

test("a launch that rejects the mode leaves a failed entry naming the mode and the backend", { timeout: 60000 }, async t => {
  const repo = await repos(t)
  const { instance, watching, request, settled } = await fake(t, { roots: [join(repo.root, "src", "*")], rejectLaunch: new RequestError("INVALID", "mode nope is not offered; offered: plan, default"), defaultBackend: "claude-agent-acp" }), childId = randomUUID()
  watching()
  await instance.sweep()
  await instance.start(request(childId, { remote: normalizeRemote(repo.origin), ref: "feature", mode: "nope" }))
  const value = await settled(childId)
  assert.equal(value.entries[0]!.failure, "START_FAILED")
  assert.match(value.entries[0]!.text, /nope/)
  assert.match(value.entries[0]!.text, /claude-agent-acp/)
  assert.match(value.entries[0]!.text, /not offered/)
})

test("offers lists pending offers of this box's children only", { timeout: 10000 }, async t => {
  const { store } = await fake(t), childId = randomUUID(), stranger = randomUUID()
  await store.create({ childId, parent, depth: 0, ref: "master" })
  const hostId = "a".repeat(64), handlerGeneration = randomUUID()
  const pending = (agentId: string, command: string) => ({ ref: { hostId, target: { agentId, handlerGeneration, providerGeneration: randomUUID() }, permissionId: randomUUID(), revision: 1 }, title: "Run", subject: { kind: "execute", rawInput: { command } }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], originCwd: "/work", toolCallId: "call" })
  const mine = pending(childId, "ls"), other = pending(stranger, "rm")
  const core = { permissions: { snapshot: async () => ({ hostId, handlerGeneration, throughSeq: 1, pending: [mine, other], receipts: [] }) } }
  const reading = createBox({ core: core as never, outbox: store, environment: () => ({}) as never, defaultBackend: async () => "codex-acp", changed: () => undefined })
  const result = await reading.offers()
  assert.equal(result.handlerGeneration, handlerGeneration)
  assert.equal(result.children.length, 1)
  assert.equal(result.children[0]!.childId, childId)
  assert.deepEqual(result.children[0]!.offers.map(value => [value.ref.permissionId, value.summary, value.kind]), [[mine.ref.permissionId, "ls", "execute"]])
})
