import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { id } from "../config/validate.js"
import { RequestError } from "../live/errors.js"

export const NAME = /^[a-z][a-z0-9_-]{0,31}$/
export const BAD_TARGET = "an agent is a canonical UUID or a name"
export const NAME_RULE = "a name is a lowercase letter followed by up to 31 lowercase letters, digits, hyphens or underscores"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CONFIRMATION_LIMIT = 4096, LABEL_BYTES = 256

export type ConfirmedNames = { hostLabel: string | null; names: Array<{ agentId: string; name: string }> }
export type NameStore = {
  list(): Promise<Map<string, string>>
  set(agentId: string, name: string | null): Promise<void>
  confirmed(): Promise<ConfirmedNames>
  confirm(value: ConfirmedNames): Promise<void>
}

export function isName(value: unknown): value is string {
  return typeof value === "string" && NAME.test(value)
}

export function parseName(value: unknown): string {
  if (!isName(value)) throw new RequestError("INVALID", NAME_RULE)
  return value
}

export function parseConfirmedNames(value: unknown): ConfirmedNames {
  const invalid = (): never => { throw new RequestError("INVALID", "invalid name confirmation") }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>, { hostLabel, names } = record
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, "hostLabel") || !Object.hasOwn(record, "names")) return invalid()
  if (hostLabel !== null && (typeof hostLabel !== "string" || hostLabel.length === 0 || Buffer.byteLength(hostLabel) > LABEL_BYTES)) return invalid()
  if (!Array.isArray(names) || names.length > CONFIRMATION_LIMIT) return invalid()
  const seen = new Set<string>()
  const entries = names.map(entry => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return invalid()
    const item = entry as Record<string, unknown>
    if (Object.keys(item).length !== 2 || !Object.hasOwn(item, "agentId") || !Object.hasOwn(item, "name")) return invalid()
    if (typeof item.agentId !== "string" || !UUID.test(item.agentId) || !isName(item.name) || seen.has(item.agentId)) return invalid()
    seen.add(item.agentId)
    return { agentId: item.agentId, name: item.name }
  })
  return { hostLabel: hostLabel as string | null, names: entries }
}

function readEntries(value: unknown): Map<string, string> {
  const result = new Map<string, string>()
  if (typeof value !== "object" || value === null) return result
  const names = (value as { names?: unknown }).names
  if (typeof names !== "object" || names === null || Array.isArray(names)) return result
  for (const [agentId, name] of Object.entries(names)) if (UUID.test(agentId) && isName(name)) result.set(agentId, name)
  return result
}

const sorted = (entries: Map<string, string>): Array<{ agentId: string; name: string }> =>
  [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([agentId, name]) => ({ agentId, name }))

export function createNameStore(root: string): NameStore {
  const dir = join(root, "names"), localFile = join(dir, "local.json"), confirmedFile = join(dir, "confirmed.json")
  let tail: Promise<unknown> = Promise.resolve()
  const queued = <T>(action: () => Promise<T>): Promise<T> => {
    const result = tail.then(action)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const load = async (file: string): Promise<unknown> => { try { return JSON.parse(await readFile(file, "utf8")) } catch { return null } }
  const save = async (file: string, value: unknown): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temporary = join(dir, `.${file.slice(dir.length + 1)}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
  const readConfirmed = async (): Promise<ConfirmedNames> => {
    const value = await load(confirmedFile), label = typeof value === "object" && value !== null ? (value as { hostLabel?: unknown }).hostLabel : null
    const hostLabel = typeof label === "string" && label.length > 0 && Buffer.byteLength(label) <= LABEL_BYTES ? label : null
    return { hostLabel, names: sorted(readEntries(value)) }
  }
  const writeConfirmed = (value: ConfirmedNames): Promise<void> =>
    save(confirmedFile, { version: 1, hostLabel: value.hostLabel, names: Object.fromEntries(value.names.map(entry => [entry.agentId, entry.name])) })
  return {
    list: async () => readEntries(await load(localFile)),
    confirmed: readConfirmed,
    set: (agentId, name) => queued(async () => {
      const key = id(agentId)
      const value = name === null ? null : parseName(name)
      const local = readEntries(await load(localFile))
      if (value === null) local.delete(key); else local.set(key, value)
      await save(localFile, { version: 1, names: Object.fromEntries(local) })
      if (value !== null) return
      const confirmed = await readConfirmed()
      if (confirmed.names.some(entry => entry.agentId === key)) await writeConfirmed({ hostLabel: confirmed.hostLabel, names: confirmed.names.filter(entry => entry.agentId !== key) })
    }),
    confirm: input => queued(async () => {
      const value = parseConfirmedNames(input)
      value.names.sort((a, b) => a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0)
      const current = await readConfirmed()
      if (JSON.stringify(current) === JSON.stringify(value)) return
      await writeConfirmed(value)
    }),
  }
}