import assert from "node:assert/strict"
import test from "node:test"
import { chmod, link, mkdtemp, readdir, realpath, rm, unlink } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createConnection, createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bindPrivateSocket, ownsPrivateSocket } from "../src/platform/private-socket.js"

const privateRoot = async (t: test.TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-ps-")))
  await chmod(root, 0o700)
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const closed = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()))

const read = (path: string) => new Promise<string>((resolve, reject) => {
  const socket = createConnection(path)
  let data = ""
  socket.setEncoding("utf8")
  socket.on("data", chunk => { data += chunk })
  socket.on("end", () => resolve(data))
  socket.on("error", reject)
})

const answering = (text: string) => (socket: { end(data: string): void }) => socket.end(text)

test("closing an older server leaves a newer server's socket in place", async t => {
  const root = await privateRoot(t)
  const older = await bindPrivateSocket(root, "x.sock", answering("a"))
  await unlink(join(root, "x.sock"))
  const newer = await bindPrivateSocket(root, "x.sock", answering("b"))
  t.after(() => closed(newer))
  await closed(older)
  assert.equal(await read(join(root, "x.sock")), "b")
  assert.equal(await ownsPrivateSocket(older), false)
  assert.equal(await ownsPrivateSocket(newer), true)
})

test("closing a server removes its own socket at once, even without a callback", async t => {
  const root = await privateRoot(t)
  const server = await bindPrivateSocket(root, "x.sock")
  assert.equal(await ownsPrivateSocket(server), true)
  server.close()
  assert.equal(existsSync(join(root, "x.sock")), false)
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith("x.sock")), [])
  assert.equal(await ownsPrivateSocket(server), false)
})

test("binding refuses an existing public path and ignores a stray private name", async t => {
  const root = await privateRoot(t)
  const stray = createServer()
  await new Promise<void>(resolve => stray.listen(join(root, "x.sock.abcdef"), resolve))
  t.after(() => closed(stray))
  const first = await bindPrivateSocket(root, "x.sock", answering("a"))
  t.after(() => closed(first))
  await assert.rejects(bindPrivateSocket(root, "x.sock"), /already exists/)
  assert.equal(await read(join(root, "x.sock")), "a")
})

test("a closed server keeps no identity, so a second close cannot remove a socket that reuses its inode", async t => {
  const root = await privateRoot(t)
  const server = await bindPrivateSocket(root, "x.sock", answering("a"))
  await link(join(root, "x.sock"), join(root, "kept"))
  await closed(server)
  await link(join(root, "kept"), join(root, "x.sock"))
  assert.equal(await ownsPrivateSocket(server), false)
  await new Promise<void>(resolve => server.close(() => resolve()))
  assert.equal(existsSync(join(root, "x.sock")), true)
})

test("a lookup failure other than a missing socket rejects instead of reporting that the socket was lost", async t => {
  if (process.getuid?.() === 0) return t.skip("root bypasses directory permissions")
  const root = await privateRoot(t)
  const server = await bindPrivateSocket(root, "x.sock", answering("a"))
  t.after(() => closed(server))
  await chmod(root, 0o000)
  try {
    await assert.rejects(ownsPrivateSocket(server), (error: NodeJS.ErrnoException) => error.code === "EACCES")
  } finally {
    await chmod(root, 0o700)
  }
  assert.equal(await ownsPrivateSocket(server), true)
})