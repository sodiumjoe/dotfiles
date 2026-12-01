import { randomBytes } from "node:crypto"
import { lstatSync, unlinkSync } from "node:fs"
import { chmod, link, lstat, realpath, unlink } from "node:fs/promises"
import { createServer, type Server, type Socket } from "node:net"
import { isAbsolute, join, sep } from "node:path"
import { assertPrivateDirectory } from "./private-state.js"
import type { HandlerInspection } from "./types.js"

const MAX_SOCKET_PATH_BYTES = 99

const identities = new WeakMap<Server, { path: string; dev: number; ino: number }>()

function removeOwnSocketSync(server: Server): void {
  const identity = identities.get(server)
  if (identity === undefined) return
  try {
    const stats = lstatSync(identity.path)
    if (stats.dev === identity.dev && stats.ino === identity.ino) unlinkSync(identity.path)
  } catch {}
}

function currentUid(): number {
  if (process.getuid === undefined) throw new Error("private sockets require a POSIX platform")
  return process.getuid()
}

function socketPath(root: string, name: string): string {
  if (name.length === 0 || name === "." || name === ".." || isAbsolute(name) || name.includes(sep) || name.includes("/") || name.includes("\\")) throw new Error("socket name must be one path component")
  const path = join(root, name)
  if (Buffer.byteLength(path, "utf8") > MAX_SOCKET_PATH_BYTES) throw new Error("socket path exceeds the Darwin-safe length bound")
  return path
}

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return true
    throw error
  }
}

export async function assertPrivateSocket(root: string, name: string): Promise<string> {
  await assertPrivateDirectory(root)
  const path = socketPath(root, name)
  const stats = await lstat(path)
  if (stats.isSymbolicLink()) throw new Error(`${path} is a symlink`)
  if (!stats.isSocket()) throw new Error(`${path} is not a socket`)
  if (stats.uid !== currentUid()) throw new Error(`${path} has the wrong owner`)
  if ((stats.mode & 0o077) !== 0) throw new Error(`${path} is not private`)
  if (await realpath(root) !== root) throw new Error(`${root} is not canonical`)
  return path
}

export async function bindPrivateSocket(root: string, name: string, connectionListener?: (socket: Socket) => void): Promise<Server> {
  await assertPrivateDirectory(root)
  const path = socketPath(root, name)
  if (!await missing(path)) {
    const stats = await lstat(path)
    if (stats.isSymbolicLink()) throw new Error(`${path} is a symlink`)
    throw new Error(`${path} already exists`)
  }
  const privatePath = socketPath(root, `${name}.${randomBytes(3).toString("hex")}`)
  const server = createServer(connectionListener)
  const close = server.close.bind(server)
  server.close = ((callback?: (error?: Error) => void) => {
    removeOwnSocketSync(server)
    identities.delete(server)
    return close(callback)
  }) as Server["close"]
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error): void => {
        server.off("listening", listening)
        reject(error)
      }
      const listening = (): void => {
        server.off("error", failed)
        resolve()
      }
      server.once("error", failed)
      server.once("listening", listening)
      server.listen(privatePath)
    })
    await chmod(privatePath, 0o600)
    try {
      await link(privatePath, path)
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") throw new Error(`${path} already exists`)
      throw error
    }
    const stats = await lstat(path)
    identities.set(server, { path, dev: stats.dev, ino: stats.ino })
    await unlink(privatePath)
    await assertPrivateSocket(root, name)
    return server
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
}

export async function ownsPrivateSocket(server: Server): Promise<boolean> {
  const identity = identities.get(server)
  if (identity === undefined) return false
  try {
    const stats = await lstat(identity.path)
    return stats.dev === identity.dev && stats.ino === identity.ino
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

export async function unlinkStalePrivateSocket(root: string, name: string, inspection: HandlerInspection): Promise<void> {
  await assertPrivateDirectory(root)
  const path = socketPath(root, name)
  if (inspection.disposition !== "stale") throw new Error("only a proven stale generation authorizes socket removal")
  const companion = name === "attachment.sock" || name === "acp.sock" || name === "bridge.sock"
  if (inspection.record.socketPath !== (companion ? socketPath(root, "handler.sock") : path)) throw new Error("stale generation socket is outside the qualified root")
  if (await missing(path)) return
  const stats = await lstat(path)
  if (stats.isSymbolicLink()) throw new Error(`${path} is a symlink`)
  if (!stats.isSocket()) throw new Error(`${path} is not a socket`)
  if (stats.uid !== currentUid()) throw new Error(`${path} has the wrong owner`)
  if (companion) await assertPrivateSocket(root, name)
  await unlink(path)
}