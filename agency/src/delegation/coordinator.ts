import { randomBytes, randomUUID } from "node:crypto"
import { hash, id, keys, object, providerId, text, type ProviderId } from "../config/validate.js"
import type { JsonObject } from "../agent/session-config.js"
import { parsePermissionRef, permissionKey, type PermissionRef } from "../agent/permission-types.js"
import type { RosterRow } from "../live/roster.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import { RequestError } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import type { ChildView } from "./box.js"
import type { ParentLink } from "./outbox.js"
import { boundSet, parseParentOffer, type ChildOffer, type OfferSet, type ParentOffer } from "./offers.js"
import { longText, validated } from "./requests.js"
import { POOL_NAME, poolName, poolOrigin, UnreadyBox, type Pool, type PoolBox } from "./pool.js"

export { POOL_NAME } from "./pool.js"
const IDLE_MS = 3600000, FAILURE_MS = 3600000, FAILURE_MISSES = 3, DELETE_AFTER_MS = 86400000, READY_MS = 600000, RECOVER_MS = 3600000, NO_BOX = "no free pool box"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, HOST = /^[0-9a-f]{64}$/
const OLD_BOX_NOTE = "mode not inherited: the box runs an older build", OLD_POOL_BOX = "the pool box runs an Agency build without delegation modes; push the dotfiles and update the box"
const ENTRY_STATES = ["answer", "failed", "interrupted"], LATE_MS = 300000, UNSUPPORTED = "UNSUPPORTED_CAPABILITY"

export type DelegateRequest =
  | { op: "start"; parent: ParentLink; parentName: string; depth: number; task: string; ref: string; remote: string; path: string; backendId?: ProviderId; model?: string; mode?: string }
  | { op: "ask"; parent: ParentLink; childId: string; text: string }
  | { op: "stop"; parent: ParentLink; childId: string }
  | { op: "list"; parent: ParentLink }
  | { op: "decide"; parent: ParentLink; ref: PermissionRef; optionId: string }
export type DrawnLink = { parent: ParentLink; kind: "child" | "message" }
export type Coordinator = { handle(request: DelegateRequest): Promise<JsonObject>; changed(hostId: string): void; tick(): void; poolStatus(hostId: string): boolean | null; offersChanged(parents: ParentLink[], force: boolean): void; drawnIn(ref: PermissionRef): DrawnLink[] }
export type CoordinatorMessages = { senders(): ParentLink[]; items(sender: ParentLink): Array<{ key: string; hostId: string; messageId: string; offer: ParentOffer }>; capable(hostId: string): boolean; empty(hostId: string): boolean | null }
type Pending = { parent: ParentLink; box: string | null; hostId: string | null; state: "choosing" | "creating" | "starting"; cancelled: boolean }
type Failure = { childId: string; parent: ParentLink; box: string | null; submissionId: string; text: string; state: string; at: number; misses: number }
type Inherit = { backendId: ProviderId; mode: string }
type ModeRecord = { modeSource: string; modeNote: string | null }
type ModeNeed = "required" | "preferred" | "none"
type BoxOffers = { generation: string | null; children: Map<string, ChildOffer[]> }
type Pushed = { parent: ParentLink; keys: Set<string>; refs: Map<string, string>; messages: Map<string, { hostId: string; messageId: string }>; ok: boolean }
type Item = { key: string; boxId: string; offer: ParentOffer; messageId?: string }

function invalid(message: string): never { throw new RequestError("INVALID", message) }

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const nullable = (value: unknown): boolean => value === null || typeof value === "string"
const count = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && value >= 0

export function childView(value: unknown): ChildView | null {
  if (!record(value) || !record(value.parent) || !Array.isArray(value.entries)) return null
  const { parent, entries } = value
  if (typeof value.childId !== "string" || !UUID.test(value.childId) || typeof parent.hostId !== "string" || !HOST.test(parent.hostId) || typeof parent.agentId !== "string" || !UUID.test(parent.agentId)) return null
  if (!count(value.depth) || !count(value.dropped) || typeof value.stopped !== "boolean" || typeof value.moved !== "boolean" || typeof value.createdAt !== "string" || typeof value.ref !== "string" || !nullable(value.open) || !nullable(value.title)) return null
  if (value.live !== null && !(record(value.live) && typeof value.live.activity === "string" && typeof value.live.editors === "number")) return null
  const valid = entries.every(item => record(item) && typeof item.submissionId === "string" && ENTRY_STATES.includes(item.state as string) && nullable(item.stopReason) && nullable(item.failure) && typeof item.text === "string" && typeof item.delivered === "boolean" && typeof item.at === "string")
  return valid ? value as unknown as ChildView : null
}

export function parseDelegateRequest(raw: unknown): DelegateRequest {
  return validated(() => {
    const value = object(raw)
    const shape = (required: string[], optional: string[] = []): ParentLink => {
      keys(value, ["op", "parent", ...required, ...optional.filter(key => Object.hasOwn(value, key))])
      const parent = object(value.parent); keys(parent, ["hostId", "agentId"])
      return { hostId: hash(parent.hostId), agentId: id(parent.agentId) }
    }
    if (value.op === "start") {
      const parent = shape(["parentName", "depth", "task", "ref", "remote", "path"], ["backendId", "model", "mode"])
      if (typeof value.parentName !== "string" || Buffer.byteLength(value.parentName) > 256) invalid("parentName must be a short string")
      if (typeof value.depth !== "number" || !Number.isInteger(value.depth) || value.depth < 0 || value.depth > 64) invalid("depth must be a small non-negative integer")
      return { op: "start", parent, parentName: value.parentName, depth: value.depth, task: longText(value.task, "task"), ref: text(value.ref, 1024), remote: text(value.remote, 1024), path: text(value.path, 4096), ...(Object.hasOwn(value, "backendId") ? { backendId: providerId(value.backendId) } : {}), ...(Object.hasOwn(value, "model") ? { model: text(value.model, 1024) } : {}), ...(Object.hasOwn(value, "mode") ? { mode: text(value.mode, 1024) } : {}) }
    }
    if (value.op === "ask") { const parent = shape(["childId", "text"]); return { op: "ask", parent, childId: id(value.childId), text: longText(value.text, "text") } }
    if (value.op === "stop") { const parent = shape(["childId"]); return { op: "stop", parent, childId: id(value.childId) } }
    if (value.op === "list") return { op: "list", parent: shape([]) }
    if (value.op === "decide") {
      const parent = shape(["ref", "optionId"])
      let ref: PermissionRef
      try { ref = parsePermissionRef(value.ref) } catch { return invalid("invalid permission ref") }
      return { op: "decide", parent, ref, optionId: text(value.optionId, 1024) }
    }
    return invalid("unknown delegate operation")
  })
}

export async function acceptUpward(payload: unknown, sourceHostId: string, coordinator: Coordinator | undefined): Promise<LiveReply> {
  const requestId = randomUUID()
  try {
    const request = parseDelegateRequest(payload)
    if (request.parent.hostId !== sourceHostId) throw new RequestError("INVALID", "a devbox may only delegate for its own agents")
    if (!coordinator) throw new RequestError("UNAVAILABLE", "the Handler is not ready")
    return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: await coordinator.handle(request) as never }
  } catch (error) { return liveErrorReply({ requestId }, error) }
}

export function parentActivity(parent: { hostId: string; agentId: string }, localHostId: string, localRows: RosterRow[], hosts: RemoteHost[]): string | null {
  const rows = parent.hostId === localHostId ? localRows : hosts.find(value => value.hostId === parent.hostId)?.agents
  return rows?.find(value => value.agentId === parent.agentId)?.live?.activity ?? null
}

export function createCoordinator(input: { hostId: string; generation: string; hosts(): RemoteHost[]; request(hostId: string, payload: JsonObject): Promise<JsonObject>; now?: () => number; idleMs?: number; pool?: Pool; deleteAfterMs?: number; readyMs?: number; enrolled?(): Promise<string[]>; activity?(parent: ParentLink): string | null; parentRow?(parent: ParentLink): RosterRow | null; parentSettings?(parent: ParentLink): Promise<{ backendId: ProviderId; mode: string | null } | null>; childName?(boxId: string, childId: string, parentHostId: string): string | null; messages?: CoordinatorMessages; log?(event: { type: string } & Record<string, unknown>): void }): Coordinator {
  const now = input.now ?? Date.now, idleMs = input.idleMs ?? IDLE_MS, deleteAfterMs = input.deleteAfterMs ?? DELETE_AFTER_MS, readyMs = input.readyMs ?? READY_MS
  const reserved = new Set<string>(), failures: Failure[] = [], cache = new Map<string, ChildView[]>(), chains = new Map<string, Promise<void>>(), parents = new Map<string, ParentLink>(), listed = new Map<string, Set<string>>()
  const marked = new Map<string, Set<string>>(), queued = new Set<string>(), reads = new Map<string, { again: boolean; done: Promise<void> }>(), unreadable = new Set<string>(), stale = new Set<string>()
  const pending = new Map<string, Pending>(), named = new Map<string, string>(), creating = new Set<string>(), deleting = new Set<string>(), waiting = new Map<string, () => void>()
  const modal = new Map<string, boolean>(), modes = new Map<string, ModeRecord>()
  const offered = new Map<string, BoxOffers>(), answered = new Set<string>(), rises = new Map<string, number>(), pushed = new Map<string, Pushed>(), legacy = new Map<string, string | null>(), messageless = new Map<string, string | null>(), marks = new Map<string, string>()
  let seq = 0
  const seen = new Map<string, boolean>(), epoch = new Map<string, number>(), fresh = new Map<string, number | undefined>(), idleSince = new Map<string, number>()
  let recoveredAt = now()
  const host = (hostId: string): RemoteHost | undefined => input.hosts().find(value => value.hostId === hostId)
  const nameOf = (value: RemoteHost): string | null => value.name ?? named.get(value.hostId) ?? null
  const pool = (value: RemoteHost): boolean => { const name = nameOf(value); return name !== null && POOL_NAME.test(name) }
  const boxName = (hostId: string): string => { const value = host(hostId); return value?.name ?? named.get(hostId) ?? value?.hostname.split(".")[0] ?? hostId.slice(0, 8) }
  const hostName = (hostId: string): string => { if (hostId === input.hostId) return "laptop"; const value = host(hostId); return value?.name ?? named.get(hostId) ?? value?.hostname.split(".")[0] ?? "" }
  const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
  const same = (a: ParentLink, b: ParentLink): boolean => a.hostId === b.hostId && a.agentId === b.agentId
  const label = (childId: string, box: string | null, state: string, note = ""): string => "[Agency child " + childId.slice(0, 8) + " · " + (box ?? "no box") + " · " + state + note + "]"
  const parentKey = (parent: ParentLink): string => parent.hostId + ":" + parent.agentId
  const parentsOf = (views: ChildView[]): ParentLink[] => [...new Map(views.map(view => [parentKey(view.parent), view.parent])).values()]
  const allParents = (): ParentLink[] => [...new Map([...parentsOf([...cache.values()].flat()), ...input.messages?.senders() ?? []].map(parent => [parentKey(parent), parent])).values()]
  const generationOf = (hostId: string): string | null => hostId === input.hostId ? input.generation : host(hostId)?.handlerGeneration ?? null
  const activeKeys = (): Set<string> => new Set(allParents().map(parentKey))
  const withLeft = (targets: ParentLink[]): ParentLink[] => {
    const found = new Map(targets.map(parent => [parentKey(parent), parent])), live = activeKeys()
    for (const [key, last] of pushed) if ((last.keys.size || !last.ok) && !live.has(key)) found.set(key, last.parent)
    return [...found.values()]
  }
  const collect = (parent: ParentLink): Item[] => {
    const items: Item[] = []
    for (const [boxId, views] of cache) {
      const known = offered.get(boxId)
      if (!known || host(boxId)?.state !== "online") continue
      const name = boxName(boxId)
      for (const view of views) {
        if (!same(view.parent, parent)) continue
        for (const offer of known.children.get(view.childId) ?? []) {
          if (offer.ref?.hostId !== boxId || offer.ref.target?.agentId !== view.childId) continue
          const childName = input.childName?.(boxId, view.childId, parent.hostId) ?? null
          try { items.push({ key: permissionKey(offer.ref), boxId, offer: parseParentOffer({ ...offer, childId: view.childId, box: name, ...(childName === null ? {} : { childName }) }) }) } catch {}
        }
      }
    }
    return items
  }
  const messageItems = (parent: ParentLink, taken: Set<string>): Item[] => {
    const source = input.messages
    if (!source || messageless.has(parent.hostId) || !source.capable(parent.hostId)) return []
    return source.items(parent).filter(item => !taken.has(item.key)).map(item => ({ key: item.key, boxId: item.hostId, offer: item.offer, messageId: item.messageId }))
  }
  const push = (parent: ParentLink, force: boolean): void => {
    if (legacy.has(parent.hostId) || parent.hostId !== input.hostId && host(parent.hostId)?.state !== "online") return
    const children = collect(parent), items = [...children, ...messageItems(parent, new Set(children.map(item => item.key)))]
    const keys = new Set(items.map(item => item.key)), key = parentKey(parent), last = pushed.get(key)
    if (!force && last?.ok && last.keys.size === keys.size && [...keys].every(value => last.keys.has(value))) return
    const { offers, more } = boundSet(items.map(item => item.offer)), bounded = new Set(offers), kept = items.filter(item => bounded.has(item.offer))
    const carried = items.some(item => item.messageId !== undefined)
    const entry: Pushed = { parent, keys, refs: new Map(kept.filter(item => item.messageId === undefined).map(item => [item.key, item.boxId])), messages: new Map(kept.flatMap(item => item.messageId === undefined ? [] : [[item.key, { hostId: item.boxId, messageId: item.messageId }] as const])), ok: true }
    pushed.set(key, entry)
    const set: OfferSet = { parentAgentId: parent.agentId, generation: input.generation, seq: ++seq, offers, more }
    input.request(parent.hostId, { op: "child-offer-set", set: set as unknown as JsonObject }).then(() => {
      if (!keys.size && pushed.get(key) === entry && !activeKeys().has(key)) pushed.delete(key)
    }, error => {
      entry.ok = false
      if (carried && error instanceof RequestError && error.code === "INVALID") {
        if (!messageless.has(parent.hostId)) messageless.set(parent.hostId, generationOf(parent.hostId))
        if (pushed.get(key) === entry) push(parent, true)
        return
      }
      if (message(error) !== UNSUPPORTED || legacy.has(parent.hostId)) return
      legacy.set(parent.hostId, generationOf(parent.hostId))
      for (const [boxId, views] of cache) if (views.some(view => same(view.parent, parent))) queueApprovals(boxId)
    })
  }
  const observe = (): void => {
    const at = now()
    for (const value of input.hosts()) {
      const up = value.state === "online"
      if (up && seen.get(value.hostId) !== true) epoch.set(value.hostId, (epoch.get(value.hostId) ?? 0) + 1)
      seen.set(value.hostId, up)
      if (!up && offered.delete(value.hostId)) for (const parent of parentsOf(cache.get(value.hostId) ?? [])) push(parent, true)
      if (!up) continue
      const mark = epoch.get(value.hostId) + ":" + (value.handlerGeneration ?? "")
      if (marks.get(value.hostId) !== mark) {
        marks.set(value.hostId, mark)
        if (legacy.has(value.hostId) && legacy.get(value.hostId) !== value.handlerGeneration) legacy.delete(value.hostId)
        if (messageless.has(value.hostId) && messageless.get(value.hostId) !== value.handlerGeneration) messageless.delete(value.hostId)
        for (const parent of allParents()) if (parent.hostId === value.hostId) push(parent, true)
      }
      if (value.agents.some(row => row.live !== null)) idleSince.delete(value.hostId); else if (!idleSince.has(value.hostId)) idleSince.set(value.hostId, at)
    }
  }
  const wake = (): void => { for (const [hostId, done] of [...waiting]) if (host(hostId)?.state === "online") done() }
  const appear = (hostId: string): Promise<boolean> => new Promise(resolve => {
    if (host(hostId)?.state === "online") { resolve(true); return }
    const timer = setTimeout(() => { waiting.delete(hostId); resolve(false) }, readyMs)
    timer.unref()
    waiting.set(hostId, () => { clearTimeout(timer); waiting.delete(hostId); resolve(true) })
  })
  const enqueue = (parent: ParentLink, key: string, job: () => Promise<void>): void => {
    if (queued.has(key)) return
    queued.add(key)
    const chain = parent.hostId + ":" + parent.agentId
    const next = (chains.get(chain) ?? Promise.resolve()).then(() => { queued.delete(key); return job() }).catch(() => undefined)
    chains.set(chain, next)
    void next.then(() => { if (chains.get(chain) === next) chains.delete(chain) })
  }
  const modeRecord = (view: ChildView): { modeSource: string | null; modeNote: string | null } => { const kept = modes.get(view.childId) ?? view; return { modeSource: kept.modeSource ?? null, modeNote: kept.modeNote ?? null } }
  const current = (boxId: string, childId: string): ChildView | undefined => cache.get(boxId)?.find(value => value.childId === childId)
  async function readOffers(boxId: string): Promise<void> {
    let next: BoxOffers
    try {
      const reply = await input.request(boxId, { op: "child-offers" }), children = new Map<string, ChildOffer[]>()
      if (Array.isArray(reply.children)) for (const item of reply.children) if (record(item) && typeof item.childId === "string" && Array.isArray(item.offers)) children.set(item.childId, item.offers.filter(record) as unknown as ChildOffer[])
      next = { generation: typeof reply.handlerGeneration === "string" ? reply.handlerGeneration : null, children }
      answered.add(boxId)
    } catch (error) {
      if (message(error) !== UNSUPPORTED) return
      answered.delete(boxId)
      next = { generation: null, children: new Map() }
    }
    if (!host(boxId)) return
    const previous = offered.get(boxId)
    offered.set(boxId, next)
    const force = !previous || previous.generation !== next.generation
    for (const parent of withLeft(parentsOf(cache.get(boxId) ?? []))) push(parent, force)
  }
  const held = (parent: ParentLink, boxId: string, key: string): boolean => {
    const rise = rises.get(key)
    return rise !== undefined && now() - rise < LATE_MS && answered.has(boxId) && !legacy.has(parent.hostId) && (input.parentRow?.(parent)?.live?.promptEditors ?? 0) > 0
  }
  async function deliverOutbox(boxId: string, childId: string): Promise<void> {
    const view = current(boxId, childId)
    if (!view) return
    const name = boxName(boxId), done: string[] = []
    for (const entry of view.entries.filter(value => !value.delivered)) {
      const note = !done.length && view.dropped > 0 ? " · " + view.dropped + " earlier answers were dropped" : ""
      let reply: JsonObject
      try { reply = await input.request(view.parent.hostId, { op: "deliver", parentAgentId: view.parent.agentId, childId, submissionId: entry.submissionId, label: label(childId, name, entry.state, note), text: entry.text }) } catch { break }
      if (reply.state === "gone") { await orphan(boxId, view); return }
      done.push(entry.submissionId)
    }
    if (!done.length) return
    await mark(boxId, childId, done)
  }
  async function mark(boxId: string, childId: string, submissionIds: string[]): Promise<void> {
    await input.request(boxId, { op: "child-mark", childId, submissionIds })
    const kept = marked.get(childId) ?? new Set<string>()
    for (const id of submissionIds) kept.add(id)
    marked.set(childId, kept)
    const latest = current(boxId, childId)
    if (!latest) return
    for (const entry of latest.entries) if (submissionIds.includes(entry.submissionId)) entry.delivered = true
    latest.dropped = 0
  }
  async function orphan(boxId: string, view: ChildView): Promise<void> {
    const { childId } = view
    await mark(boxId, childId, view.entries.filter(entry => !entry.delivered).map(entry => entry.submissionId))
    const latest = current(boxId, childId) ?? view
    latest.stopped = true
    input.log?.({ type: "child_orphaned", childId, parentAgentId: view.parent.agentId, parentHostId: view.parent.hostId, boxId })
    await input.request(boxId, { op: "child-stop", childId }).catch(() => { latest.stopped = false })
  }
  const approvals = new Map<string, number>()
  const queueApprovals = (boxId: string): void => {
    const box = host(boxId)
    if (!box) return
    for (const view of cache.get(boxId) ?? []) {
      const live = box.agents.find(row => row.agentId === view.childId)?.live
      if (view.stopped || !live) continue
      const key = view.childId + ":" + live.providerGeneration, announced = approvals.get(key) ?? 0
      if (live.pendingApprovals < announced) approvals.set(key, live.pendingApprovals)
      if (live.pendingApprovals <= announced) { rises.delete(key); continue }
      if (!rises.has(key)) rises.set(key, now())
      if ((input.activity?.(view.parent) ?? "idle") !== "idle" || held(view.parent, boxId, key)) continue
      enqueue(view.parent, "approval:" + key, async () => {
        const latest = host(boxId)?.agents.find(row => row.agentId === view.childId)?.live
        if (!latest || latest.providerGeneration !== live.providerGeneration || latest.pendingApprovals <= (approvals.get(key) ?? 0) || held(view.parent, boxId, key)) return
        const name = boxName(boxId), count = latest.pendingApprovals
        const text = "This child is waiting for " + count + " permission " + (count === 1 ? "approval" : "approvals") + " on " + name + ", so its turn cannot finish. The prompts also appear in your chat when the user opens this session; otherwise they are answered with :AgencyPermissions in the editor, or with agy permissions on the box. Tell the user; do not try to answer them yourself."
        const reply = await input.request(view.parent.hostId, { op: "deliver", parentAgentId: view.parent.agentId, childId: view.childId, submissionId: randomUUID(), label: label(view.childId, name, "needs approval"), text })
        if (reply.state === "gone") return
        approvals.set(key, count)
        rises.delete(key)
      })
    }
  }
  const queueOutbox = (boxId: string, view: ChildView): void => { if (view.entries.some(entry => !entry.delivered) && (input.activity?.(view.parent) ?? "idle") === "idle") enqueue(view.parent, boxId + ":" + view.childId, () => deliverOutbox(boxId, view.childId)) }
  const drop = (failure: Failure): void => { const index = failures.indexOf(failure); if (index >= 0) failures.splice(index, 1) }
  const queueFailure = (failure: Failure): void => {
    if (now() - failure.at > FAILURE_MS) { drop(failure); return }
    enqueue(failure.parent, "failure:" + failure.childId, async () => {
      if (!failures.includes(failure)) return
      try { await input.request(failure.parent.hostId, { op: "deliver", parentAgentId: failure.parent.agentId, childId: failure.childId, submissionId: failure.submissionId, label: label(failure.childId, failure.box, failure.state), text: failure.text }) } catch (error) {
        if (error instanceof RequestError && error.code === "NOT_FOUND" && ++failure.misses >= FAILURE_MISSES) drop(failure)
        throw error
      }
      drop(failure)
    })
  }
  const pinned = (view: ChildView): boolean => {
    const parent = parents.get(view.childId)
    if (!parent) { parents.set(view.childId, { hostId: view.parent.hostId, agentId: view.parent.agentId }); return true }
    return same(parent, view.parent)
  }
  function read(hostId: string): Promise<void> {
    const running = reads.get(hostId)
    if (running) { running.again = true; return running.done }
    const state = { again: false, done: Promise.resolve() }
    state.done = (async () => {
      try {
        do {
          state.again = false
          observe()
          const at = epoch.get(hostId)
          const reply = await input.request(hostId, { op: "children" })
          if (!Array.isArray(reply.children)) throw new RequestError("FAILED", "invalid children reply")
          modal.set(hostId, reply.modes === true)
          if (!host(hostId)) return
          const ids = new Set(reply.children.map(value => record(value) && typeof value.childId === "string" ? value.childId : null).filter((value): value is string => value !== null))
          for (const childId of listed.get(hostId) ?? []) if (!ids.has(childId)) { parents.delete(childId); marked.delete(childId); modes.delete(childId) }
          listed.set(hostId, ids)
          const checked = reply.children.map(childView), views = checked.filter((view): view is ChildView => view !== null && pinned(view))
          if (checked.includes(null) || (reply.unreadable !== undefined && reply.unreadable !== 0)) { if (!unreadable.has(hostId)) input.log?.({ type: "pool_box_unreadable", hostId, name: boxName(hostId) }); unreadable.add(hostId) } else unreadable.delete(hostId)
          stale.delete(hostId)
          for (const view of views) { const kept = marked.get(view.childId); if (kept) for (const entry of view.entries) if (kept.has(entry.submissionId)) entry.delivered = true }
          cache.set(hostId, views)
          fresh.set(hostId, at)
          for (const view of views) queueOutbox(hostId, view)
          await readOffers(hostId)
          queueApprovals(hostId)
        } while (state.again)
      } catch (error) { stale.add(hostId); fresh.delete(hostId); throw error } finally { reads.delete(hostId) }
    })()
    reads.set(hostId, state)
    return state.done
  }
  async function choose(origin: string, tried: Set<string>, need: ModeNeed): Promise<RemoteHost | string> {
    const hosts = input.hosts()
    if (hosts.length && hosts.every(value => nameOf(value) === null)) return "no free pool box (pool names are unavailable; check pay remote list)"
    const open = (value: RemoteHost): boolean => value.state === "online" && !tried.has(value.hostId) && !reserved.has(value.hostId) && !deleting.has(value.hostId) && !creating.has(nameOf(value) ?? "") && !value.agents.some(row => row.live !== null)
    const mine = poolOrigin(origin), boxes = hosts.filter(value => pool(value) && open(value)), own = (value: RemoteHost): boolean => poolOrigin(POOL_NAME.exec(nameOf(value)!)![1]!) === mine
    await Promise.all(boxes.filter(box => !cache.has(box.hostId) || stale.has(box.hostId)).map(box => read(box.hostId).catch(() => undefined)))
    const free = (hostId: string): boolean => {
      const value = host(hostId)
      return !!value && open(value) && input.messages?.empty(hostId) !== false && (need !== "required" || modal.get(hostId) === true) && !stale.has(hostId) && !unreadable.has(hostId) && cache.get(hostId)?.every(view => view.stopped) === true
    }
    const ordered = [...boxes.filter(own), ...boxes.filter(value => !own(value))]
    const box = (need === "preferred" ? ordered.find(value => free(value.hostId) && modal.get(value.hostId) === true) : undefined) ?? ordered.find(value => free(value.hostId))
    if (!box) return NO_BOX
    reserved.add(box.hostId)
    return box
  }
  const fail = (childId: string, parent: ParentLink, box: string | null, text: string, state = "failed"): Failure => { const failure = { childId, parent, box, submissionId: randomUUID(), text, state, at: now(), misses: 0 }; failures.push(failure); return failure }
  const abandon = async (pool: Pool, name: string, reason: string): Promise<string> => {
    input.log?.({ type: "pool_box_abandoned", name, reason })
    try { await pool.remove(name) } catch (error) {
      input.log?.({ type: "pool_delete_failed", name, message: message(error) })
      return "; " + name + " was created but never became ready, and deleting it failed (" + message(error) + "); it is still in your pay account"
    }
    return "; " + name + " was created but never became ready and was moved to the recycle bin (pay remote recover " + name + " restores it)"
  }
  async function create(pool: Pool, job: Pending, origin: string, give: (box: string | null, text: string, soon?: boolean) => void): Promise<RemoteHost | null> {
    const taken = new Set([...input.hosts().map(value => value.name).filter((value): value is string => value !== null), ...named.values(), ...creating])
    const name = poolName(poolOrigin(origin), () => randomBytes(2).toString("hex"), taken)
    job.state = "creating"; job.box = name
    creating.add(name)
    let made: PoolBox
    try { made = await pool.create(name) } catch (error) { give(name, "could not create " + name + ": " + message(error) + (error instanceof UnreadyBox ? await abandon(pool, name, message(error)) : ""), true); return null } finally { creating.delete(name) }
    named.set(made.hostId, name)
    if (job.cancelled) return null
    reserved.add(made.hostId); job.hostId = made.hostId
    const up = await appear(made.hostId), box = host(made.hostId)
    if (!job.cancelled && up && box) return box
    reserved.delete(made.hostId)
    if (!job.cancelled) give(name, name + " did not come online within " + (readyMs % 60000 ? readyMs / 1000 + " seconds" : readyMs / 60000 + " minutes"), true)
    return null
  }
  async function launch(childId: string, request: Extract<DelegateRequest, { op: "start" }>, job: Pending): Promise<void> {
    const tried = new Set<string>(), origin = hostName(request.parent.hostId)
    let inherit: Inherit | null = null
    if (!request.mode && input.parentSettings) {
      const settings = await input.parentSettings(request.parent).catch(() => null)
      if (settings?.mode && (!request.backendId || request.backendId === settings.backendId)) inherit = { backendId: settings.backendId, mode: settings.mode }
    }
    const need: ModeNeed = request.mode ? "required" : inherit ? "preferred" : "none"
    const give = (box: string | null, text: string, soon = false): void => {
      pending.delete(childId)
      if (job.cancelled) return
      const failure = fail(childId, request.parent, box, text)
      if (soon) queueFailure(failure)
    }
    for (;;) {
      job.state = "choosing"; job.box = null; job.hostId = null
      const chosen = await choose(origin, tried, need)
      const maker = chosen === NO_BOX && !job.cancelled ? input.pool : undefined
      const box = maker ? await create(maker, job, origin, give) : chosen
      if (box === null) return
      if (typeof box === "string") return give(null, box)
      if (job.cancelled) { reserved.delete(box.hostId); return }
      const name = boxName(box.hostId)
      tried.add(box.hostId)
      job.state = "starting"; job.box = name; job.hostId = box.hostId
      try {
        if (maker && need !== "none") await read(box.hostId)
        const capable = modal.get(box.hostId) === true
        if (request.mode && !capable) return give(name, OLD_POOL_BOX, true)
        const skipped = inherit !== null && !capable
        if (!capable) modes.set(childId, { modeSource: "default", modeNote: skipped ? OLD_BOX_NOTE : null })
        await input.request(box.hostId, { op: "child-start", childId, parent: request.parent, depth: request.depth, task: request.task, ref: request.ref, remote: request.remote, path: request.path, ...(request.backendId ? { backendId: request.backendId } : {}), ...(request.model ? { model: request.model } : {}), ...(request.mode ? { mode: request.mode } : {}), ...(inherit && capable ? { inherit } : {}) })
        idleSince.set(box.hostId, now())
        const views = cache.get(box.hostId) ?? []
        if (!views.some(view => view.childId === childId)) cache.set(box.hostId, [...views, { version: 1, childId, parent: request.parent, depth: request.depth, ref: request.ref, createdAt: new Date(now()).toISOString(), open: null, stopped: false, dropped: 0, entries: [], live: null, title: null, moved: false }])
        pending.delete(childId)
        const view = current(box.hostId, childId)
        if (skipped && !job.cancelled) queueFailure(fail(childId, request.parent, name, OLD_BOX_NOTE, "mode not inherited"))
        if (job.cancelled && view) { view.stopped = true; void input.request(box.hostId, { op: "child-stop", childId }).catch(() => { view.stopped = false }) }
        return
      } catch (error) {
        modes.delete(childId)
        if (!maker && error instanceof RequestError && error.code === "BUSY") { stale.add(box.hostId); continue }
        return give(name, "could not start the child on " + name + ": " + message(error))
      } finally { reserved.delete(box.hostId) }
    }
  }
  function start(request: Extract<DelegateRequest, { op: "start" }>): JsonObject {
    const childId = randomUUID(), job: Pending = { parent: request.parent, box: null, hostId: null, state: "choosing", cancelled: false }
    parents.set(childId, request.parent)
    pending.set(childId, job)
    void launch(childId, request, job).catch(error => { pending.delete(childId); if (!job.cancelled) fail(childId, request.parent, null, "could not start the child: " + message(error)) })
    return { state: "starting", childId, box: null }
  }
  const recover = (): void => {
    recoveredAt = now()
    const { pool, enrolled } = input
    if (!pool || !enrolled) return
    void (async () => {
      const hostnames = await enrolled()
      if (!hostnames.length) return
      for (const box of await pool.unfinished(new Set(hostnames))) named.set(box.hostId, box.name)
    })().catch(error => input.log?.({ type: "pool_recover_failed", message: message(error) }))
  }
  const forget = (): void => {
    const known = new Set(input.hosts().map(value => value.hostId)), withdrawn: ChildView[] = []
    for (const hostId of new Set([...cache.keys(), ...listed.keys(), ...unreadable, ...stale, ...seen.keys(), ...idleSince.keys(), ...deleting, ...offered.keys(), ...answered, ...marks.keys(), ...legacy.keys(), ...messageless.keys()])) {
      if (known.has(hostId) || hostId === input.hostId) continue
      if (offered.delete(hostId)) withdrawn.push(...cache.get(hostId) ?? [])
      marks.delete(hostId); legacy.delete(hostId); messageless.delete(hostId); answered.delete(hostId)
      for (const childId of [...listed.get(hostId) ?? [], ...(cache.get(hostId) ?? []).map(view => view.childId)]) { parents.delete(childId); marked.delete(childId); modes.delete(childId) }
      cache.delete(hostId); listed.delete(hostId); modal.delete(hostId); unreadable.delete(hostId); stale.delete(hostId)
      seen.delete(hostId); epoch.delete(hostId); fresh.delete(hostId); idleSince.delete(hostId)
      if (deleting.delete(hostId)) named.delete(hostId)
    }
    for (const parent of parentsOf(withdrawn)) push(parent, false)
    const live = activeKeys()
    for (const [key, last] of pushed) if (!known.has(last.parent.hostId) && last.parent.hostId !== input.hostId && !live.has(key)) pushed.delete(key)
  }
  const sweep = (pool: Pool, at: number): void => {
    for (const value of input.hosts()) {
      const name = nameOf(value), hostId = value.hostId, since = idleSince.get(hostId)
      if (name === null || !POOL_NAME.test(name) || value.state !== "online" || value.agents.some(row => row.live !== null) || since === undefined || at - since < deleteAfterMs) continue
      if (reserved.has(hostId) || deleting.has(hostId) || [...pending.values()].some(job => job.hostId === hostId) || unreadable.has(hostId) || reads.has(hostId) || input.messages?.empty(hostId) === false) continue
      if ((cache.get(hostId) ?? []).some(view => !view.stopped || view.entries.some(entry => !entry.delivered))) continue
      if (stale.has(hostId) || !cache.has(hostId) || !fresh.has(hostId) || fresh.get(hostId) !== epoch.get(hostId)) { void read(hostId).catch(() => undefined); continue }
      deleting.add(hostId)
      input.log?.({ type: "pool_box_deleting", hostId, name })
      void pool.remove(name).catch(error => { deleting.delete(hostId); idleSince.set(hostId, now()); input.log?.({ type: "pool_delete_failed", hostId, name, message: message(error) }) })
    }
  }
  const locate = (parent: ParentLink, childId: string): { boxId: string; view: ChildView } => {
    for (const [boxId, views] of cache) {
      const view = views.find(value => value.childId === childId)
      if (view && same(view.parent, parent)) return { boxId, view }
    }
    throw new RequestError("NOT_FOUND", "child " + childId + " is not one of your children")
  }
  async function decide(request: Extract<DelegateRequest, { op: "decide" }>): Promise<JsonObject> {
    const childId = request.ref.target.agentId, last = pushed.get(parentKey(request.parent)), ref = permissionKey(request.ref)
    const target = last?.messages.get(ref)?.hostId
    if (target === undefined && ![...cache.values()].some(views => views.some(view => view.childId === childId && same(view.parent, request.parent)))) throw new RequestError("NOT_FOUND", "not your child")
    const boxId = target ?? last?.refs.get(ref)
    if (boxId === undefined) throw new RequestError("INVALID", "answered elsewhere or withdrawn")
    const reply = await input.request(boxId, { op: "decide", ref: request.ref as unknown as JsonObject, optionId: request.optionId })
    const state = record(reply.receipt) ? reply.receipt.state : null
    return { state: "decided", outcome: state === "applied" ? "applied" : state === "withdrawn" || state === "stale" ? "elsewhere" : "unknown", optionId: request.optionId }
  }
  const waitingFor = (parent: ParentLink, childId: string): Pending | undefined => { const job = pending.get(childId); return job && same(job.parent, parent) ? job : undefined }
  recover()
  return {
    offersChanged(parents, force) {
      for (const parent of withLeft(parents)) push(parent, force)
    },
    drawnIn(ref) {
      const key = permissionKey(ref), child = parents.get(ref.target.agentId)
      const senders = (input.messages?.senders() ?? []).filter(sender => input.messages!.items(sender).some(item => permissionKey(item.offer.ref) === key))
      const links: DrawnLink[] = [...child ? [{ parent: child, kind: "child" as const }] : [], ...senders.map(parent => ({ parent, kind: "message" as const }))]
      return links.filter((link, index) => links.findIndex(other => parentKey(other.parent) === parentKey(link.parent)) === index)
    },
    poolStatus(hostId) {
      const name = host(hostId)?.name ?? named.get(hostId) ?? null
      return name === null ? null : POOL_NAME.test(name)
    },
    async handle(request) {
      if (request.op === "start") return start(request)
      if (request.op === "ask") {
        if (waitingFor(request.parent, request.childId)) throw new RequestError("BUSY", "child " + request.childId + " is still starting")
        const { boxId } = locate(request.parent, request.childId)
        await input.request(boxId, { op: "child-ask", childId: request.childId, text: request.text })
        return { state: "accepted", childId: request.childId }
      }
      if (request.op === "stop") {
        const job = waitingFor(request.parent, request.childId)
        if (job) { job.cancelled = true; pending.delete(request.childId); return { state: "stopped", childId: request.childId } }
        const { boxId } = locate(request.parent, request.childId)
        await input.request(boxId, { op: "child-stop", childId: request.childId })
        const view = current(boxId, request.childId)
        if (view) view.stopped = true
        return { state: "stopped", childId: request.childId }
      }
      if (request.op === "decide") return decide(request)
      const children = [...cache].flatMap(([boxId, views]) => views.filter(view => same(view.parent, request.parent)).map(view => ({
        childId: view.childId, box: boxName(boxId), state: view.stopped ? "stopped" : view.live?.activity ?? "starting",
        pendingApprovals: view.stopped ? 0 : host(boxId)?.agents.find(row => row.agentId === view.childId)?.live?.pendingApprovals ?? view.live?.pendingApprovals ?? 0,
        answers: { delivered: view.entries.filter(entry => entry.delivered).length, undelivered: view.entries.filter(entry => !entry.delivered).length }, moved: view.moved, title: view.title,
        mode: host(boxId)?.agents.find(row => row.agentId === view.childId)?.live?.mode ?? view.live?.mode ?? view.mode ?? null, ...modeRecord(view) })))
      const starting = [...pending].filter(([, job]) => same(job.parent, request.parent)).map(([childId, job]) => ({ childId, box: job.box, state: job.state, pendingApprovals: 0, answers: { delivered: 0, undelivered: 0 }, moved: false, title: null, mode: null, modeSource: null, modeNote: null }))
      return { state: "children", children: [...children, ...starting] }
    },
    changed(hostId) {
      forget()
      observe()
      wake()
      const value = host(hostId)
      if (value?.state === "online" && pool(value)) void read(hostId).catch(() => undefined)
      for (const [boxId, views] of cache) if (boxId === hostId || views.some(view => view.parent.hostId === hostId)) queueApprovals(boxId)
      for (const [boxId, views] of cache) for (const view of views) if (view.parent.hostId === hostId) queueOutbox(boxId, view)
      for (const failure of [...failures]) if (failure.parent.hostId === hostId) queueFailure(failure)
    },
    tick() {
      forget()
      observe()
      wake()
      for (const failure of [...failures]) queueFailure(failure)
      for (const value of input.hosts()) if (value.state === "online" && pool(value) && (!cache.has(value.hostId) || stale.has(value.hostId) && !fresh.has(value.hostId)) && !reads.has(value.hostId)) void read(value.hostId).catch(() => undefined)
      for (const boxId of cache.keys()) queueApprovals(boxId)
      for (const parent of withLeft(allParents())) push(parent, false)
      const at = now()
      for (const [boxId, views] of cache) {
        const box = host(boxId)
        if (!box) continue
        for (const view of views) {
          const row = box.agents.find(value => value.agentId === view.childId)
          if (view.stopped || row?.live?.activity !== "idle" || row.live.editors !== 0 || !(at - Date.parse(row.lastActivityAt ?? view.createdAt) > idleMs)) continue
          view.stopped = true
          void input.request(boxId, { op: "child-stop", childId: view.childId }).catch(() => { view.stopped = false })
        }
      }
      if (input.pool) sweep(input.pool, at)
      if (at - recoveredAt >= RECOVER_MS) recover()
    },
  }
}