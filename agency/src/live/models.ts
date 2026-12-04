import { spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { readProfiles } from "../config/providers.js"
import { parseModels, type Model } from "../config/models.js"
import { type ProviderId } from "../config/validate.js"
import { type ProviderProfile } from "../config/providers.js"
import type { SessionConfiguration } from "../agent/session-config.js"
import { RequestError } from "./errors.js"
import { readPrivateJson, writePrivateJson } from "../platform/private-state.js"

export type ModelListing = { backendId: ProviderId; models: Model[]; error: string | null }
export type ModelSource = (profile: ProviderProfile, timeoutMs: number) => Promise<Model[]>
export type ModelEvent = { type: "model_listing_failed" | "model_store_failed"; backendId: ProviderId; message: string }
export type ModelCache = { list(backendId: ProviderId): Promise<ModelListing>; observe(backendId: ProviderId, modelOption: string, configuration: SessionConfiguration): void }

const WORKER = fileURLToPath(new URL("./model-worker.js", import.meta.url)), PARENT_WATCH = new URL("../agent/parent-watch.js", import.meta.url).href

export const workerModels: ModelSource = (profile, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["--import", PARENT_WATCH, WORKER], { detached: true, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, AGENCY_PARENT_PID: String(process.pid) } })
  let output = "", settled = false, closed = false
  const finish = (error: Error | null, models?: Model[]): void => {
    if (settled) return
    settled = true; clearTimeout(timer)
    if (!closed && child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL") } catch {}
    if (error) reject(error); else resolve(models!)
  }
  const timer = setTimeout(() => finish(new RequestError("UNAVAILABLE", "model listing for " + profile.id + " timed out after " + timeoutMs + " ms")), timeoutMs)
  child.stdout!.on("data", (bytes: Buffer) => { output += bytes.toString("utf8"); if (output.length > 1048576) finish(new RequestError("FAILED", "model listing output too large")) })
  child.on("error", error => finish(new RequestError("UNAVAILABLE", "model listing could not start: " + error.message)))
  child.on("close", () => {
    closed = true
    try {
      const reply = JSON.parse(output) as { ok: boolean; models?: unknown; message?: string }
      if (reply.ok) finish(null, parseModels(reply.models, profile.id))
      else finish(new RequestError("UNAVAILABLE", "model listing for " + profile.id + " failed: " + String(reply.message)))
    } catch { finish(new RequestError("FAILED", "model listing for " + profile.id + " ended without a result")) }
  })
  child.stdin!.end(JSON.stringify(profile))
})

export function sessionModels(backendId: ProviderId, modelOption: string, configuration: SessionConfiguration): string[] {
  const option = configuration.configOptions.find(value => value.id === modelOption)
  const values = (entries: unknown): string[] => Array.isArray(entries) ? entries.flatMap(entry => {
    const value = entry as { value?: unknown; options?: unknown } | null
    return value && typeof value.value === "string" ? [value.value] : value && Array.isArray(value.options) ? values(value.options) : []
  }) : []
  if (option) return values(option.options)
  const models = configuration.models as { availableModels?: Array<{ modelId?: unknown }> } | null
  return backendId === "claude-agent-acp" && Array.isArray(models?.availableModels) ? models.availableModels.flatMap(model => typeof model.modelId === "string" ? [model.modelId] : []) : []
}

export function createModelCache(input: { root: string; timeoutMs?: number; source?: ModelSource; log?: (event: ModelEvent) => void }): ModelCache {
  const cached = new Map<ProviderId, Model[]>(), fresh = new Set<ProviderId>(), flights = new Map<ProviderId, Promise<Model[]>>(), source = input.source ?? workerModels, timeoutMs = input.timeoutMs ?? 20000
  const directory = join(input.root, "models"), path = (backendId: ProviderId): string => join(directory, backendId + ".json")
  const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
  const failed = (type: ModelEvent["type"], backendId: ProviderId, error: unknown): void => { try { input.log?.({ type, backendId, message: reason(error).slice(0, 512) }) } catch {} }
  async function load(backendId: ProviderId): Promise<Model[] | null> {
    try {
      const saved = await readPrivateJson(path(backendId)) as { version?: unknown; models?: unknown } | null
      if (!saved || saved.version !== 1) throw new Error(path(backendId) + " is not a saved model listing")
      return parseModels(saved.models, backendId)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed("model_store_failed", backendId, error)
      return null
    }
  }
  async function store(backendId: ProviderId, models: Model[]): Promise<void> {
    try {
      try { await mkdir(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
      await writePrivateJson(path(backendId), { version: 1, models })
    } catch (error) { failed("model_store_failed", backendId, error) }
  }
  function refresh(backendId: ProviderId): Promise<Model[]> {
    let flight = flights.get(backendId)
    if (!flight) {
      flight = (async () => {
        const profile = (await readProfiles(input.root)).find(value => value.id === backendId && value.enabled)
        if (!profile) throw new RequestError("UNAVAILABLE", "backend " + backendId + " is not configured")
        const models = await source(profile, timeoutMs)
        await store(backendId, models)
        cached.set(backendId, models); fresh.add(backendId)
        return models
      })()
      flight.catch(error => failed("model_listing_failed", backendId, error)).finally(() => flights.delete(backendId))
      flights.set(backendId, flight)
    }
    return flight
  }
  return {
    async list(backendId) {
      if (!cached.has(backendId)) { const saved = await load(backendId); if (saved && !cached.has(backendId)) cached.set(backendId, saved) }
      const known = cached.get(backendId)
      if (known) {
        if (!fresh.has(backendId)) refresh(backendId).catch(() => undefined)
        return { backendId, models: structuredClone(known), error: null }
      }
      try { return { backendId, models: structuredClone(await refresh(backendId)), error: null } }
      catch (error) { return { backendId, models: [], error: reason(error) } }
    },
    observe(backendId, modelOption, configuration) {
      const known = cached.get(backendId), ids = sessionModels(backendId, modelOption, configuration)
      if (!known || !ids.length || ids.length === known.length && ids.every(id => known.some(model => model.modelId === id))) return
      cached.set(backendId, ids.map(id => known.find(model => model.modelId === id) ?? { providerId: backendId, modelId: id, resolvedModelId: null, displayName: id, reasoning: { state: "unknown" }, modes: { state: "unknown" }, availability: "advertised" }))
    },
  }
}