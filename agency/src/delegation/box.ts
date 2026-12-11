import { randomUUID } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import type { LaunchEnvironment } from "../agent/environment.js"
import type { LiveAgent } from "../live/state.js"
import type { LiveCore } from "../live/core.js"
import { RequestError } from "../live/errors.js"
import type { ProviderId } from "../config/validate.js"
import { DEFAULT_ROOTS, findCheckout, prepareCheckout } from "./checkout.js"
import type { Outbox, OutboxStore, ParentLink } from "./outbox.js"
import { recordTurns } from "./recorder.js"
import { reduceOffer, type ChildOffer } from "./offers.js"

export type ChildStart = { childId: string; parent: ParentLink; depth: number; task: string; ref: string; remote: string; path: string; backendId?: ProviderId; model?: string; mode?: string; inherit?: { backendId: ProviderId; mode: string } }
export type ChildView = Outbox & { live: ReturnType<LiveCore["liveRows"]>[number]["live"]; title: string | null; moved: boolean }
export type Box = {
  start(request: ChildStart): Promise<{ state: "accepted"; childId: string }>
  ask(childId: string, text: string): Promise<{ state: "accepted" }>
  stop(childId: string): Promise<{ state: "stopped" }>
  children(): Promise<{ children: ChildView[]; unreadable: number; modes: true }>
  mark(childId: string, submissionIds: string[]): Promise<{ state: "marked" }>
  offers(): Promise<{ handlerGeneration: string; children: Array<{ childId: string; offers: ChildOffer[] }> }>
  watch(): () => void
  sweep(): Promise<void>
  flushed(): Promise<void>
}

export function createBox(input: { core: LiveCore; outbox: OutboxStore; roots?: string[]; environment(): LaunchEnvironment; defaultBackend(): Promise<ProviderId>; changed(): void; stopping?(): boolean; log?(event: { type: string } & Record<string, unknown>): void }): Box {
  const { core, outbox } = input, recorders = new Map<string, { childId: string; close(): void }>(), unclaimed = new Set<string>(), reading = new Set<string>(), submitting = new Set<string>()
  const bornAt = Date.now()
  let reserving = false, stopped = false, swept = false, listing = false
  const attach = (agent: LiveAgent): void => {
    const generation = agent.tuple.providerGeneration
    if (recorders.has(generation)) return
    const recorder = recordTurns({ childId: agent.agentId, conversation: agent.conversation, outbox, running: () => agent.running.size ? [...agent.running].at(-1)! : null, changed: input.changed, ...(input.log ? { log: input.log } : {}) })
    recorders.set(generation, { childId: agent.agentId, close: () => recorder.close() })
  }
  const live = (childId: string): LiveAgent | undefined => core.liveAgents().find(agent => agent.agentId === childId && agent.phase === "ready")
  const idle = (agent: LiveAgent): boolean => core.liveRows().find(row => row.agentId === agent.agentId)?.live?.activity === "idle"
  const fail = async (childId: string, message: string): Promise<void> => {
    await outbox.append(childId, { submissionId: randomUUID(), state: "failed", stopReason: null, failure: "START_FAILED", text: message }, { stop: true })
    input.changed()
  }
  const run = async (request: ChildStart, mode: string | null, backendId: ProviderId | undefined): Promise<void> => {
    let stashed = false, launched = false, launching = false
    const closed = async (): Promise<boolean> => (await outbox.read(request.childId))?.stopped !== false
    try {
      const dir = await findCheckout(request.remote, input.roots ?? DEFAULT_ROOTS)
      if (!dir) throw new Error("no checkout on this box has origin " + request.remote)
      const target = resolve(dir, request.path), within = relative(dir, target)
      if (within === ".." || within.startsWith("../") || isAbsolute(within)) throw new Error("invalid path: " + request.path)
      stashed = (await prepareCheckout(dir, request.ref, "agency child " + request.childId)).stashed
      const cwd = await stat(target).then(value => value.isDirectory() ? target : dir, () => dir)
      const inside = relative(await realpath(dir), await realpath(cwd))
      if (inside === ".." || inside.startsWith("../") || isAbsolute(inside)) throw new Error("invalid path: " + request.path)
      if (await closed()) return
      launched = true; launching = true
      const agent = await (await core.launch({ agentId: request.childId, cwd, environment: input.environment(), ...(backendId ? { backendId } : {}), ...(request.model ? { model: request.model } : {}), ...(mode ? { mode } : {}) })).ready
      launching = false
      if (await closed()) { await core.stop(request.childId).catch(() => undefined); return }
      attach(agent)
      await core.submitAcp(agent.tuple, { submissionId: randomUUID(), prompt: [{ type: "text", text: request.task }] })
    } catch (error) {
      if (launched) await core.stop(request.childId).catch(() => undefined)
      const reason = error instanceof Error ? error.message : String(error)
      const message = (launching && mode ? "could not start with mode " + mode + " on backend " + (backendId ?? await input.defaultBackend().catch(() => "default")) + ": " + reason : reason) + (stashed ? " (local changes were stashed as \"agency child " + request.childId + "\")" : "")
      await fail(request.childId, message).catch(() => undefined)
    } finally { submitting.delete(request.childId) }
  }
  const exited = async (childId: string): Promise<void> => {
    const at = new Date().toISOString()
    await outbox.update(childId, value => {
      if (value.stopped) return
      if (value.open && !value.entries.some(entry => entry.submissionId === value.open)) value.entries.push({ submissionId: value.open, state: "interrupted", stopReason: null, failure: null, text: "(no text)", delivered: false, at })
      else if (!value.entries.length) value.entries.push({ submissionId: randomUUID(), state: "failed", stopReason: null, failure: "EXITED", text: "the child agent exited", delivered: false, at })
      value.open = null
      value.stopped = true
    })
    input.changed()
  }
  const scan = (): void => {
    const present = new Set(core.liveAgents().map(agent => agent.tuple.providerGeneration))
    for (const [key, recorder] of [...recorders]) {
      if (present.has(key)) continue
      recorders.delete(key)
      recorder.close()
      if (!stopped && !input.stopping?.() && !submitting.has(recorder.childId) && !core.liveAgents().some(agent => agent.agentId === recorder.childId)) void exited(recorder.childId).catch(() => undefined)
    }
    for (const key of [...unclaimed]) if (!present.has(key)) unclaimed.delete(key)
    for (const agent of core.liveAgents()) {
      const generation = agent.tuple.providerGeneration
      if (agent.phase !== "ready" || recorders.has(generation) || unclaimed.has(generation) || reading.has(generation)) continue
      reading.add(generation)
      void outbox.read(agent.agentId).then(value => { if (!value) unclaimed.add(generation); else if (!stopped && agent.phase === "ready") attach(agent) }).catch(() => undefined).finally(() => reading.delete(generation))
    }
    if (!swept || listing || stopped || input.stopping?.()) return
    listing = true
    void outbox.list().then(({ outboxes }) => {
      if (stopped || input.stopping?.()) return
      for (const value of outboxes) if (!value.stopped && !submitting.has(value.childId) && !core.liveAgents().some(agent => agent.agentId === value.childId)) void exited(value.childId).catch(() => undefined)
    }).catch(() => undefined).finally(() => { listing = false })
  }
  return {
    async start(request) {
      let mode: string | null = null, modeSource: "requested" | "inherited" | "default" = "default"
      if (reserving) throw new RequestError("BUSY", "this box is already running a child")
      reserving = true
      try {
        if (await outbox.read(request.childId)) return { state: "accepted", childId: request.childId }
        const listed = await outbox.list()
        if (listed.unreadable || listed.outboxes.some(value => !value.stopped)) throw new RequestError("BUSY", "this box is already running a child")
        const backend = request.backendId ?? (request.inherit ? await input.defaultBackend() : undefined)
        const inherited = request.inherit !== undefined && request.inherit.backendId === backend
        mode = request.mode ?? (inherited ? request.inherit!.mode : null)
        modeSource = request.mode ? "requested" : inherited ? "inherited" : "default"
        submitting.add(request.childId)
        await outbox.create({ childId: request.childId, parent: request.parent, depth: request.depth, ref: request.ref, mode, modeSource }).catch(error => { submitting.delete(request.childId); throw error })
      } finally { reserving = false }
      input.changed()
      void run(request, mode, request.backendId)
      return { state: "accepted", childId: request.childId }
    },
    async ask(childId, text) {
      if (submitting.has(childId)) throw new RequestError("BUSY", "child " + childId + " is busy")
      submitting.add(childId)
      try {
        const value = await outbox.read(childId), agent = live(childId)
        if (!value || value.stopped || !agent) throw new RequestError("NOT_FOUND", "child " + childId + " is not live")
        if (!idle(agent)) throw new RequestError("BUSY", "child " + childId + " is busy")
        attach(agent)
        await core.submitAcp(agent.tuple, { submissionId: randomUUID(), prompt: [{ type: "text", text }] })
        return { state: "accepted" }
      } finally { submitting.delete(childId) }
    },
    async stop(childId) {
      if (!await outbox.read(childId)) return { state: "stopped" }
      await outbox.update(childId, value => { value.stopped = true })
      input.changed()
      if (core.liveAgents().some(agent => agent.agentId === childId)) void core.stop(childId).catch(() => undefined)
      return { state: "stopped" }
    },
    async children() {
      const { outboxes, unreadable } = await outbox.list(), rows = core.liveRows()
      return { unreadable, modes: true, children: outboxes.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(value => {
        const row = rows.find(item => item.agentId === value.childId)
        return { ...value, live: row?.live ?? null, title: row?.title ?? null, moved: value.stopped && outboxes.some(other => other.createdAt > value.createdAt) }
      }) }
    },
    async offers() {
      const snapshot = await core.permissions.snapshot(), { outboxes } = await outbox.list(), known = new Set(outboxes.map(value => value.childId)), grouped = new Map<string, ChildOffer[]>()
      for (const offer of snapshot.pending) {
        const childId = offer.ref.target.agentId
        if (!known.has(childId)) continue
        grouped.set(childId, [...grouped.get(childId) ?? [], reduceOffer(offer)])
      }
      return { handlerGeneration: snapshot.handlerGeneration, children: [...grouped].map(([childId, offers]) => ({ childId, offers })) }
    },
    async mark(childId, submissionIds) {
      await outbox.update(childId, value => { for (const entry of value.entries) if (submissionIds.includes(entry.submissionId)) entry.delivered = true; value.dropped = 0 })
      input.changed()
      return { state: "marked" }
    },
    watch() {
      stopped = false
      void (async () => {
        let after: string | null = null
        while (!stopped) {
          try { scan() } catch {}
          after = await core.changed(after, 30000).catch(() => null)
        }
      })()
      return () => { stopped = true; for (const recorder of recorders.values()) recorder.close(); recorders.clear() }
    },
    async sweep() {
      while (!stopped) {
        const status = core.handoffStatus()
        if (!status || !status.pending.length) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      try {
        for (const value of (await outbox.list()).outboxes) {
          if (value.stopped || Date.parse(value.createdAt) >= bornAt || core.liveAgents().some(agent => agent.agentId === value.childId)) continue
          if (value.open) await outbox.append(value.childId, { submissionId: value.open, state: "interrupted", stopReason: null, failure: null, text: "" })
          else if (!value.entries.length) await outbox.append(value.childId, { submissionId: randomUUID(), state: "failed", stopReason: null, failure: "START_FAILED", text: "the box's Handler restarted before the child started" })
          await outbox.update(value.childId, current => { current.stopped = true })
        }
      } catch (error) {
        input.log?.({ type: "child_sweep_failed", message: String(error).slice(0, 512) })
      } finally {
        swept = true
        input.changed()
      }
    },
    flushed: () => outbox.flushed(),
  }
}