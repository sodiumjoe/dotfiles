import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { RequestError } from "../src/live/errors.js"
import { createSessionProjects, parseProject, projectEnvironment } from "../src/live/session-projects.js"

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b"
async function fresh(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "agency-projects-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const file = (root: string) => join(root, "projects", "session-projects.json")

test("set records a project and survives reopening", async t => {
  const root = await fresh(t), store = await createSessionProjects({ root })
  await store.set(A, "agency-session-labels")
  assert.equal(store.get(A), "agency-session-labels")
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")), { version: 1, agents: { [A]: "agency-session-labels" } })
  assert.equal((await stat(join(root, "projects"))).mode & 0o777, 0o700)
  assert.equal((await stat(file(root))).mode & 0o777, 0o600)
  await store.close()
  assert.equal((await createSessionProjects({ root })).get(A), "agency-session-labels")
})

test("set null clears it", async t => {
  const root = await fresh(t), store = await createSessionProjects({ root })
  await store.set(A, "dotfiles")
  await store.set(A, null)
  assert.equal(store.get(A), null)
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")).agents, {})
})

test("forget removes an agent", async t => {
  const root = await fresh(t), store = await createSessionProjects({ root })
  await store.set(A, "dotfiles")
  await store.set(B, "agency")
  store.forget(A)
  assert.equal(store.get(A), null)
  await store.flush()
  const reopened = await createSessionProjects({ root })
  assert.deepEqual([reopened.get(A), reopened.get(B)], [null, "agency"])
})

test("a malformed file or entry loads as empty", async t => {
  const root = await fresh(t)
  await mkdir(join(root, "projects"), { recursive: true })
  for (const text of ["{not json", "null", JSON.stringify({ version: 2, agents: { [A]: "dotfiles" } }), JSON.stringify({ version: 1, agents: [] }), JSON.stringify({ version: 1, agents: { [A]: 5, [B]: "Bad" } })]) {
    await writeFile(file(root), text)
    const store = await createSessionProjects({ root })
    assert.deepEqual([store.get(A), store.get(B)], [null, null], text)
  }
})

test("unknown agents are pruned on load", async t => {
  const root = await fresh(t), store = await createSessionProjects({ root })
  await store.set(A, "dotfiles")
  await store.set(B, "agency")
  await store.close()
  const reopened = await createSessionProjects({ root, known: agentId => agentId === B })
  assert.deepEqual([reopened.get(A), reopened.get(B)], [null, "agency"])
})

test("set after close does nothing", async t => {
  const root = await fresh(t), store = await createSessionProjects({ root })
  await store.set(A, "dotfiles")
  await store.close()
  await store.set(B, "agency")
  store.forget(A)
  await store.flush()
  assert.deepEqual([store.get(A), store.get(B)], ["dotfiles", null])
  assert.deepEqual(JSON.parse(await readFile(file(root), "utf8")).agents, { [A]: "dotfiles" })
})

test("parseProject rejects 'Bad', '-x', and a 65-character slug with the project error message", () => {
  const message = "a project is a work project slug: lowercase letters, digits and hyphens, up to 64"
  for (const bad of ["Bad", "-x", "a".repeat(65)]) assert.throws(() => parseProject(bad), (error: unknown) => error instanceof RequestError && error.code === "INVALID" && error.message === message, bad)
  assert.equal(parseProject("a".repeat(64)), "a".repeat(64))
  assert.equal(parseProject("0-agency"), "0-agency")
})

test("projectEnvironment sets CLAUDE_PROJECT", () => {
  assert.deepEqual(projectEnvironment({ PATH: "/bin" }, "dotfiles"), { PATH: "/bin", CLAUDE_PROJECT: "dotfiles" })
  assert.deepEqual(projectEnvironment({ PATH: "/bin", CLAUDE_PROJECT: "stale" }, "dotfiles"), { PATH: "/bin", CLAUDE_PROJECT: "dotfiles" })
})

test("projectEnvironment removes a stale CLAUDE_PROJECT when the project is null", () => {
  assert.deepEqual(projectEnvironment({ PATH: "/bin", CLAUDE_PROJECT: "stale" }, null), { PATH: "/bin" })
  assert.deepEqual(projectEnvironment({ PATH: "/bin" }, null), { PATH: "/bin" })
})

test("projectEnvironment does not change its input", () => {
  const environment = Object.freeze({ PATH: "/bin", CLAUDE_PROJECT: "stale" })
  projectEnvironment(environment, "dotfiles")
  projectEnvironment(environment, null)
  assert.deepEqual(environment, { PATH: "/bin", CLAUDE_PROJECT: "stale" })
})