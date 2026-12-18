import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { LaunchEnvironment } from "../agent/environment.js"
import { RequestError } from "./errors.js"

export const PROJECT = /^[a-z0-9][a-z0-9-]{0,63}$/
const PROJECT_RULE = "a project is a work project slug: lowercase letters, digits and hyphens, up to 64"

export type SessionProjects = { get(agentId: string): string | null; set(agentId: string, project: string | null): Promise<void>; forget(agentId: string): void; flush(): Promise<void>; close(): Promise<void> }

export function isProject(value: unknown): value is string {
  return typeof value === "string" && PROJECT.test(value)
}

export function parseProject(value: unknown): string {
  if (!isProject(value)) throw new RequestError("INVALID", PROJECT_RULE)
  return value
}

async function load(file: string, known: (agentId: string) => boolean): Promise<Map<string, string>> {
  const projects = new Map<string, string>()
  let value: unknown
  try { value = JSON.parse(await readFile(file, "utf8")) } catch { return projects }
  if (typeof value !== "object" || value === null || (value as { version?: unknown }).version !== 1) return projects
  const agents = (value as { agents?: unknown }).agents
  if (typeof agents !== "object" || agents === null || Array.isArray(agents)) return projects
  for (const [agentId, project] of Object.entries(agents)) if (isProject(project) && known(agentId)) projects.set(agentId, project)
  return projects
}

export function projectEnvironment(environment: LaunchEnvironment, project: string | null): LaunchEnvironment {
  const { CLAUDE_PROJECT: _, ...rest } = environment
  return project === null ? rest : { ...rest, CLAUDE_PROJECT: project }
}

export async function createSessionProjects(input: { root: string; known?: (agentId: string) => boolean; failed?: (error: unknown) => void }): Promise<SessionProjects> {
  const dir = join(input.root, "projects"), file = join(dir, "session-projects.json")
  const projects = await load(file, input.known ?? (() => true))
  let closed = false, unsaved = false, tail: Promise<void> = Promise.resolve()
  const save = async (): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temporary = join(dir, `.session-projects.json.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, agents: Object.fromEntries(projects) }), { mode: 0o600 })
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
  const write = (): Promise<void> => {
    const written = tail.then(save)
    tail = written.then(() => { unsaved = false }, () => { unsaved = true })
    return written
  }
  const flush = (): Promise<void> => tail.then(() => unsaved ? write() : undefined)
  return {
    get: agentId => projects.get(agentId) ?? null,
    async set(agentId, project) {
      if (closed) return
      if (project === null) projects.delete(agentId)
      else projects.set(agentId, parseProject(project))
      await write()
    },
    forget(agentId) { if (!closed && projects.delete(agentId)) void write().catch(error => input.failed?.(error)) },
    flush,
    close() { closed = true; return flush() },
  }
}