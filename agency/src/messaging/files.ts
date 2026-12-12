import { randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export type JsonFiles = {
  read<T>(name: string): Promise<T | null>
  write(name: string, value: unknown): Promise<void>
  remove(name: string): Promise<void>
  names(): Promise<string[]>
  queued<T>(name: string, action: () => Promise<T>): Promise<T>
  flushed(): Promise<void>
}

export function createJsonFiles(dir: string, options: { sweep?: boolean } = {}): JsonFiles {
  const queues = new Map<string, Promise<unknown>>()
  const swept = options.sweep === false ? Promise.resolve() : readdir(dir).then(names => Promise.all(names.filter(name => name.startsWith(".") && name.endsWith(".tmp")).map(name => rm(join(dir, name), { force: true }))), () => []).then(() => undefined)
  const file = (name: string): string => {
    if (!name || name.startsWith(".") || name.includes("/") || name.includes("\\") || name.includes("\0")) throw new Error("invalid file name")
    return join(dir, name + ".json")
  }
  const queued = <T>(name: string, action: () => Promise<T>): Promise<T> => {
    const result = (queues.get(name) ?? swept).then(action), tail = result.then(() => undefined, () => undefined)
    queues.set(name, tail)
    void tail.then(() => { if (queues.get(name) === tail) queues.delete(name) })
    return result
  }
  return {
    read: async <T>(name: string): Promise<T | null> => {
      const path = file(name)
      await swept
      try { return JSON.parse(await readFile(path, "utf8")) as T } catch { return null }
    },
    write: async (name, value) => {
      const path = file(name)
      await swept
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const temporary = join(dir, `.${name}.${randomUUID()}.tmp`)
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
      await rename(temporary, path)
    },
    remove: async name => { const path = file(name); await swept; await rm(path, { force: true }) },
    names: async () => {
      await swept
      try { return (await readdir(dir)).filter(name => name.endsWith(".json") && !name.startsWith(".")).map(name => name.slice(0, -5)) } catch { return [] }
    },
    queued,
    flushed: () => Promise.all([swept, ...queues.values()]).then(() => undefined),
  }
}