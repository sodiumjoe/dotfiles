import { permissionKey, type PermissionOffer, type PermissionRef } from "../agent/permission-types.js"
import type { JsonObject } from "../agent/session-config.js"
import { reduceOffer } from "../delegation/offers.js"
import type { DrawnLink } from "../delegation/coordinator.js"
import { RequestError } from "../live/errors.js"
import type { RosterRow } from "../live/roster.js"
import type { AttentionHost } from "./attention.js"
import { orderOptions } from "./option-order.js"
import type { DialogContent, DialogHandle } from "./permission-dialog.js"
import type { Approvals } from "./remote-requests.js"

export type DialogControllerInput = {
  rows(): AttentionHost[]
  localHostId: string
  approvals(): Promise<Approvals>
  decide(ref: PermissionRef, optionId: string): Promise<unknown>
  drawnIn(ref: PermissionRef): DrawnLink[]
  show(content: DialogContent): DialogHandle
  notify(title: string, message: string): void
  enabled(): Promise<boolean>
  now?(): number
  log?(event: { type: string } & Record<string, unknown>): void
}
export type DialogController = { tick(): Promise<boolean>; changed(hostId: string): void; close(): void }

const HOLD_MS = 1500, REMOTE_HOLD_MS = 5000, WAIT_MS = 60000, MAX_BUTTONS = 9, SUMMARY_LINES = 12
const UNKNOWN = "Outcome unknown: check :AgencyPermissions"
type Agent = { host: AttentionHost; row: RosterRow }
type Item = { key: string; offer: PermissionOffer }
type Queued = Item & { agent: Agent; link: DrawnLink | undefined }
type View = { agents: Map<string, Agent>; focused(key: string): boolean; at: number }
type Open = { key: string; ref: PermissionRef; options: JsonObject[]; label: string; handle: DialogHandle; own: boolean; at: number }

const agentKey = (hostId: string, agentId: string): string => hostId + ":" + agentId
const cut = (value: string, limit: number): string => { const chars = [...value]; return chars.length > limit ? chars.slice(0, limit).join("") : value }
const describe = (error: unknown): string => { try { return error instanceof Error ? String(error.message) : String(error) } catch { return "unreadable error" } }
const label = ({ host, row }: Agent): string => (row.title ?? "Agent " + row.agentId.slice(0, 8)) + " on " + host.label

export function createDialogController(input: DialogControllerInput): DialogController {
  const now = input.now ?? Date.now
  const dismissed = new Set<string>(), failed = new Set<string>(), notified = new Set<string>(), decided = new Set<string>(), waited = new Set<string>()
  const firstSeen = new Map<string, number>(), behind = new Map<string, number>()
  let cache = new Map<string, Item[]>(), answered = new Set<string>(), held = new Map<string, string>(), reported = new Set<string>(), open: Open | null = null, closedAt = -Infinity
  let dirty = true, signature = "", stopped = false, again = false, running: Promise<boolean> | null = null
  const announce = (message: string) => { try { input.notify("Agency", message) } catch {} }
  const excluded = (key: string) => dismissed.has(key) || failed.has(key) || notified.has(key) || decided.has(key)

  function view(): View {
    const agents = new Map<string, Agent>()
    for (const host of input.rows()) for (const row of host.agents) agents.set(agentKey(host.hostId, row.agentId), { host, row })
    const at = now(), since = at - closedAt, holding = open !== null, fresh = new Set(reported)
    const live = (key: string) => (agents.get(key)?.row.live?.focusedEditors ?? 0) > 0
    if (holding) for (const [key, { host }] of agents) if (live(key)) held.set(key, host.hostId)
    const holds = (hostId: string | undefined) => hostId !== undefined && (holding || (hostId === input.localHostId ? since < HOLD_MS : !fresh.has(hostId) && since < REMOTE_HOLD_MS))
    return { agents, at, focused: key => live(key) || holds(held.get(key)) }
  }
  function release(entry: Open) {
    if (open !== entry) return
    open = null; closedAt = now(); reported = new Set(); dirty = true
  }
  function note(ref: PermissionRef, type: string, fields: Record<string, unknown>) {
    try { input.log?.({ type, hostId: ref.hostId, agentId: ref.target.agentId, ...fields }) } catch {}
  }
  function shut(reason: string) {
    const entry = open
    if (!entry) return
    entry.own = true; release(entry)
    note(entry.ref, "permission_dialog_closed", { reason })
    entry.handle.close()
  }
  function record(ref: PermissionRef, error: unknown) {
    note(ref, "permission_dialog_failed", { message: describe(error) })
  }
  function failure(key: string, ref: PermissionRef, name: string, error: unknown) {
    failed.add(key)
    record(ref, error)
    announce(name + " needs approval")
  }
  async function fetch() {
    dirty = false
    let reply: Approvals
    try { reply = await input.approvals() } catch (error) { dirty = true; throw error }
    const next = new Map<string, Item[]>(), at = now()
    for (const host of reply.hosts) next.set(host.hostId, host.state === "available" ? host.value.pending.map(offer => ({ key: permissionKey(offer.ref), offer })) : host.code === "UNAVAILABLE" ? cache.get(host.hostId) ?? [] : [])
    cache = next
    answered = new Set(reply.hosts.flatMap(host => host.state === "available" ? host.value.receipts.filter(receipt => receipt.state !== "stale").map(receipt => permissionKey(receipt.ref)) : []))
    const pending = new Set([...cache.values()].flat().map(item => item.key))
    for (const key of pending) if (!firstSeen.has(key)) firstSeen.set(key, at)
    for (const set of [dismissed, failed, notified, decided, waited]) for (const key of set) if (!pending.has(key)) set.delete(key)
    for (const map of [firstSeen, behind]) for (const key of map.keys()) if (!pending.has(key)) map.delete(key)
  }
  function queue(v: View): Queued[] {
    const result: Queued[] = []
    for (const items of cache.values()) for (const item of items) {
      const key = agentKey(item.offer.ref.hostId, item.offer.ref.target.agentId), agent = v.agents.get(key)
      if (!agent || !agent.row.live?.pendingApprovals || v.focused(key) || excluded(item.key)) continue
      const links = input.drawnIn(item.offer.ref)
      if (links.some(({ parent }) => v.focused(agentKey(parent.hostId, parent.agentId)))) continue
      result.push({ ...item, agent, link: links[0] })
    }
    return result.sort((a, b) => firstSeen.get(a.key)! - firstSeen.get(b.key)! || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }
  function reason(entry: Open, v: View): string {
    if (![...cache.values()].some(items => items.some(item => item.key === entry.key))) return answered.has(entry.key) ? "answered_elsewhere" : "gone"
    const focused = v.focused(agentKey(entry.ref.hostId, entry.ref.target.agentId)) || input.drawnIn(entry.ref).some(({ parent }) => v.focused(agentKey(parent.hostId, parent.agentId)))
    return focused ? "focused" : "gone"
  }
  function content(item: Queued, options: JsonObject[], v: View): DialogContent {
    const { row, host } = item.agent, offer = item.offer, link = item.link
    const child = link?.kind === "child", own = row.title ?? (child ? "" : "Agent ") + row.agentId.slice(0, 8)
    const other = link && (v.agents.get(agentKey(link.parent.hostId, link.parent.agentId))?.row.title ?? "Agent " + link.parent.agentId.slice(0, 8))
    const name = !link ? own : child ? "child " + own + " of " + other : own + " (message from " + other + ")"
    const summary = reduceOffer(offer).summary.split("\n").slice(0, SUMMARY_LINES).join("\n")
    return { title: "Agency · " + name + " on " + host.label, body: [cut(offer.title, 200), summary, offer.originCwd].filter(part => part !== "").join("\n\n"),
      buttons: options.map((option, index) => index + 1 + "  " + cut(typeof option.name === "string" ? option.name : String(option.optionId), 60)) }
  }
  function choose(entry: Open, choice: number | null) {
    if (entry.own) return
    release(entry)
    const ms = now() - entry.at
    if (choice === null) { dismissed.add(entry.key); note(entry.ref, "permission_dialog_dismissed", { ms }); return }
    const option = entry.options[choice - 1]
    if (!option) return failure(entry.key, entry.ref, entry.label, new Error("the dialog returned button " + choice))
    decided.add(entry.key)
    note(entry.ref, "permission_dialog_answered", { optionId: String(option.optionId), ms })
    Promise.resolve().then(() => input.decide(entry.ref, String(option.optionId))).then(reply => {
      const state = (reply as { receipt?: { state?: unknown } } | null)?.receipt?.state
      if (state === "uncertain" || state === "claimed") announce(UNKNOWN)
    }, error => {
      failed.add(entry.key)
      announce(error instanceof RequestError && error.code === "UNAVAILABLE" ? UNKNOWN : describe(error))
    }).finally(() => { dirty = true })
  }
  function present(item: Queued, v: View) {
    const name = label(item.agent), options = orderOptions(item.offer.options)
    if (options.length > MAX_BUTTONS) { notified.add(item.key); announce(name + " needs approval with more than nine options; use Neovim or :AgencyPermissions"); return }
    const focused = new Map([...v.agents].filter(([key]) => v.focused(key)).map(([key, agent]) => [key, agent.host.hostId]))
    let handle: DialogHandle
    try { handle = input.show(content(item, options, v)) } catch (error) { return failure(item.key, item.offer.ref, name, error) }
    const entry: Open = { key: item.key, ref: item.offer.ref, options, label: name, handle, own: false, at: now() }
    open = entry; held = focused
    note(entry.ref, "permission_dialog_shown", { options: options.length })
    handle.result.then(choice => choose(entry, choice), error => { if (entry.own) return; release(entry); failure(entry.key, entry.ref, entry.label, error) }).catch(error => record(entry.ref, error))
  }

  async function run(): Promise<boolean> {
    const enabled = await input.enabled()
    if (stopped) return enabled
    if (!enabled) { shut("disabled"); return false }
    let v = view()
    const candidates = [...v.agents].filter(([, agent]) => (agent.row.live?.pendingApprovals ?? 0) > 0)
    const next = candidates.map(([key, { row }]) => key + ":" + row.live!.providerGeneration + ":" + row.live!.pendingApprovals).sort().join("\n")
    if (next !== signature) { signature = next; dirty = true }
    if (dirty && candidates.some(([key]) => !v.focused(key))) { await fetch(); if (stopped) return enabled; v = view() }
    const items = queue(v)
    const shown = open
    if (shown && !items.some(item => item.key === shown.key)) shut(reason(shown, v))
    for (const item of items) {
      if (open) break
      try { present(item, v) } catch (error) { failure(item.key, item.offer.ref, label(item.agent), error) }
    }
    const current = open
    for (const key of behind.keys()) if (!current || !items.some(item => item.key === key)) behind.delete(key)
    if (current) for (const item of items) {
      if (item.key === current.key) continue
      const since = behind.get(item.key) ?? v.at
      behind.set(item.key, since)
      if (v.at - since >= WAIT_MS && !waited.has(item.key)) { waited.add(item.key); announce(label(item.agent) + " needs approval") }
    }
    return true
  }
  function tick(): Promise<boolean> {
    if (stopped) return Promise.resolve(false)
    if (running) { again = true; return running }
    const current = run().finally(() => {
      running = null
      if (again && !stopped) { again = false; void tick().catch(() => {}) }
    })
    running = current
    return current
  }
  return {
    tick,
    changed(hostId) { reported.add(hostId); dirty = true; void tick().catch(() => {}) },
    close() { stopped = true; shut("shutdown") },
  }
}