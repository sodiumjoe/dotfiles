import { utimes } from "node:fs/promises"
import type { Server } from "node:net"
import { join } from "node:path"
import { ownsPrivateSocket } from "../platform/private-socket.js"
import { readHandlerRecord, writeHandlerRecord } from "../platform/private-state.js"
import { inspectHandlerGeneration, withStartupLock } from "../platform/singleton.js"
import type { HandlerGenerationRecord, PlatformAdapter } from "../platform/types.js"

export type OwnershipInput = { root: string; generation: string; record: () => HandlerGenerationRecord; server: Server; adapter: PlatformAdapter }

async function holder(input: OwnershipInput, path: string): Promise<"self" | "other" | "lost"> {
  let current: HandlerGenerationRecord
  try {
    current = await readHandlerRecord(path)
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "lost"
    throw error
  }
  if (current.generation === input.generation) return "self"
  return (await inspectHandlerGeneration(input.root, input.adapter))?.disposition === "live" ? "other" : "lost"
}

export async function checkOwnership(input: OwnershipInput): Promise<"owned" | "restored" | "superseded"> {
  try {
    if (!(await ownsPrivateSocket(input.server))) return "superseded"
    const path = join(input.root, "handler.json")
    const found = await holder(input, path)
    if (found === "self") {
      const now = new Date()
      await utimes(path, now, now)
      return "owned"
    }
    if (found === "other") return "owned"
    return await withStartupLock({ root: input.root, adapter: input.adapter, lockTimeoutSeconds: 1 }, async guard => {
      if (await holder(input, path) !== "lost") return "owned"
      guard.assertHeld()
      await writeHandlerRecord(path, input.record())
      return "restored"
    })
  } catch {
    return "owned"
  }
}