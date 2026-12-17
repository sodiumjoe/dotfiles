import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export type FocusTimes = { get(agentId: string): string | null; touch(agentIds: string[]): void; forget(agentId: string): void; flush(): Promise<void>; close(): Promise<void> }

async function load(file: string, known: (agentId: string) => boolean): Promise<Map<string, string>> {
  const times = new Map<string, string>()
  let value: unknown
  try { value = JSON.parse(await readFile(file, "utf8")) } catch { return times }
  if (typeof value !== "object" || value === null || (value as { version?: unknown }).version !== 1) return times
  const agents = (value as { agents?: unknown }).agents
  if (typeof agents !== "object" || agents === null || Array.isArray(agents)) return times
  for (const [agentId, at] of Object.entries(agents)) if (typeof at === "string" && !Number.isNaN(Date.parse(at)) && known(agentId)) times.set(agentId, at)
  return times
}

export async function createFocusTimes(input: { root: string; known?: (agentId: string) => boolean; now?: () => number; delayMs?: number; failed?: (error: unknown) => void }): Promise<FocusTimes> {
  const dir = join(input.root, "focus"), file = join(dir, "last-focused.json"), now = input.now ?? Date.now, delayMs = input.delayMs ?? 10000
  const times = await load(file, input.known ?? (() => true))
  let timer: NodeJS.Timeout | undefined, dirty = false, closed = false, tail: Promise<void> = Promise.resolve()
  const save = async (): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temporary = join(dir, `.last-focused.json.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, agents: Object.fromEntries(times) }), { mode: 0o600 })
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
  const flush = (): Promise<void> => {
    clearTimeout(timer)
    timer = undefined
    if (!dirty) return tail
    dirty = false
    const written = tail.then(save)
    tail = written.catch(() => { dirty = true })
    return written
  }
  const changed = (): void => {
    dirty = true
    if (timer) return
    timer = setTimeout(() => { void flush().catch(error => input.failed?.(error)) }, delayMs)
    timer.unref()
  }
  return {
    get: agentId => times.get(agentId) ?? null,
    touch(agentIds) {
      if (closed || !agentIds.length) return
      const at = new Date(now()).toISOString()
      for (const agentId of agentIds) times.set(agentId, at)
      changed()
    },
    forget(agentId) { if (!closed && times.delete(agentId)) changed() },
    flush,
    close() { closed = true; return flush() },
  }
}