import type { LaunchEnvironment } from "../agent/environment.js"
import type { OfferStore } from "../delegation/offer-store.js"
import type { LiveCore } from "../live/core.js"
import { RequestError } from "../live/errors.js"
import type { LiveAgent } from "../live/state.js"
import type { Exchange } from "./exchange.js"
import { APPROVAL_HOLD_MS, TURN_INTERRUPTED, approvalPrompt, expiredPrompt, keyString, replyPrompt, requestPrompt, restoreFailed } from "./model.js"
import type { InboxEntry, Queues } from "./queues.js"
import type { Records } from "./records.js"

export type Delivery = { run(options?: { restores: boolean }): Promise<void>; start(): Promise<void>; idle(): Promise<void> }
export type DeliveryInput = {
  core: LiveCore
  records: Records
  queues: Queues
  exchange: Exchange
  offers: OfferStore
  passThrough(): boolean
  holdMs?: number
  environment(): LaunchEnvironment
  stopping(): boolean
  beforeSubmit?(agent: LiveAgent, entry: InboxEntry): void
  held?(agentId: string): Promise<boolean>
  delivered?(agentId: string, entry: InboxEntry): void
  now?(): number
  log?(event: { type: string } & Record<string, unknown>): void
}

type Mode = { restores: boolean; startup: boolean }
type Attempt = "accepted" | "gone" | "held"
type Hold = "wait" | "drop" | "deliver"

const BACKOFF_MS = 60000, BACKOFF_LIMIT_MS = 900000
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)
const permanent = (error: unknown): boolean => error instanceof RequestError && (error.code === "NOT_FOUND" || error.code === "UNAVAILABLE" && error.message.includes("did not stop cleanly"))
const describe = (entry: InboxEntry): Record<string, unknown> => ({ messageId: entry.item.key.messageId, kind: entry.item.key.kind, n: entry.item.key.n })
const closing = (entry: InboxEntry): boolean => entry.item.key.kind === "reply" && entry.item.final

function promptOf(entry: InboxEntry): string | null {
  const { item, from } = entry
  if (item.key.kind === "request") return requestPrompt(item, from)
  if (item.key.kind === "reply") return replyPrompt(item, from)
  if (item.key.kind === "approval") return approvalPrompt(item, from)
  if (item.key.kind === "expired") return expiredPrompt(item, from)
  return null
}

export function createDelivery(input: DeliveryInput): Delivery {
  const { core, records, queues, exchange } = input
  const now = input.now ?? Date.now, holdMs = input.holdMs ?? APPROVAL_HOLD_MS
  const stamp = (): string => new Date(now()).toISOString()
  const backoff = new Map<string, { failures: number; until: number }>(), holding = new Map<string, Set<string>>()
  let flight: Promise<void> | null = null, queued: { mode: Mode; promise: Promise<void> } | null = null

  const liveAgent = (agentId: string): LiveAgent | undefined => core.liveAgents().find(agent => agent.agentId === agentId)
  const idleNow = (agentId: string): boolean => core.liveRows().find(row => row.agentId === agentId)?.live?.activity === "idle"
  const setWaiting = (agentId: string, entry: InboxEntry): Promise<InboxEntry | null> => queues.inbox.update(agentId, entry.item.key, value => { value.state = "waiting"; value.generation = null })

  async function leave(agentId: string, entry: InboxEntry): Promise<void> {
    const { key } = entry.item
    if (closing(entry)) await records.sent.remove(key.messageId)
    else if (key.kind === "reply") await records.sent.update(key.messageId, value => { value.delivered = Math.max(value.delivered ?? 0, key.n) })
    await queues.inbox.remove(agentId, [key])
  }

  const carried = (agentId: string, messageId: string): boolean => {
    const set = input.offers.get(agentId)
    return !!set && [...set.offers, ...set.more].some(offer => offer.messageId === messageId)
  }

  function hold(agentId: string, entry: InboxEntry): Hold {
    const name = keyString(entry.item.key), held = holding.get(agentId), through = input.passThrough()
    if (through && core.messageEditors(agentId) > 0 && now() - Date.parse(entry.at) < holdMs) {
      if (held) held.add(name)
      else holding.set(agentId, new Set([name]))
      return "wait"
    }
    if (!held?.has(name)) return "deliver"
    return through && !carried(agentId, entry.item.key.messageId) ? "drop" : "deliver"
  }

  function prune(agentId: string, entries: InboxEntry[]): void {
    const held = holding.get(agentId)
    if (!held) return
    const present = new Set(entries.map(entry => keyString(entry.item.key)))
    for (const name of held) if (!present.has(name)) held.delete(name)
    if (held.size === 0) holding.delete(agentId)
  }

  async function supersede(agentId: string, entry: InboxEntry): Promise<void> {
    const { messageId } = entry.item.key
    const earlier = (await queues.inbox.list(agentId)).filter(other => other.item.key.kind === "approval" && other.item.key.messageId === messageId && other.state === "waiting" && other.arrived < entry.arrived)
    if (earlier.length > 0) await queues.inbox.remove(agentId, earlier.map(other => other.item.key))
  }

  async function accept(agentId: string, entry: InboxEntry): Promise<void> {
    if (entry.item.key.kind === "request") {
      const at = stamp()
      await records.received.update(entry.item.key.messageId, value => {
        if (value.state !== "delivering") return
        value.state = "working"
        value.handling = entry.submissionId
        value.repliedInTurn = false
        value.activityAt = at
      })
    }
    await leave(agentId, entry)
    await supersede(agentId, entry)
    input.delivered?.(agentId, entry)
  }

  async function closeRequest(entry: InboxEntry, text: string, status: "failed" | "interrupted"): Promise<void> {
    const record = await records.received.get(entry.item.key.messageId)
    if (record && record.state !== "closed" && record.replies === 0) await exchange.respond(record, { text, final: true, status, stopReason: null })
  }

  async function interrupt(agentId: string, entry: InboxEntry): Promise<void> {
    input.log?.({ type: "message_entry_interrupted", agentId, ...describe(entry) })
    if (entry.item.key.kind === "request") await closeRequest(entry, TURN_INTERRUPTED, "interrupted")
    await leave(agentId, entry)
  }

  async function settle(agentId: string, entry: InboxEntry, mode: Mode): Promise<void> {
    const agent = liveAgent(agentId)
    if (agent?.turns?.inspect(entry.submissionId)) return accept(agentId, entry)
    if (mode.startup || !agent || entry.generation !== agent.tuple.providerGeneration) return interrupt(agentId, entry)
    await setWaiting(agentId, entry)
  }

  async function failAll(agentId: string, reason: string): Promise<void> {
    for (const entry of await queues.inbox.list(agentId)) {
      if (entry.item.key.kind === "request") await closeRequest(entry, restoreFailed(reason), "failed")
      else input.log?.({ type: "message_reply_dropped", agentId, ...describe(entry), reason })
      await leave(agentId, entry)
    }
  }

  async function revive(agentId: string, mode: Mode): Promise<boolean> {
    const held = backoff.get(agentId)
    if (held && (!mode.restores || now() < held.until)) return false
    try {
      await core.restore(agentId, input.environment())
      backoff.delete(agentId)
      return true
    } catch (error) {
      if (permanent(error)) {
        backoff.delete(agentId)
        input.log?.({ type: "message_restore_refused", agentId, message: errorText(error) })
        await failAll(agentId, error instanceof Error ? error.message : String(error))
        return false
      }
      const failures = (held?.failures ?? 0) + 1
      backoff.set(agentId, { failures, until: now() + Math.min(BACKOFF_MS * 2 ** (failures - 1), BACKOFF_LIMIT_MS) })
      input.log?.({ type: "message_restore_failed", agentId, failures, message: errorText(error) })
      return false
    }
  }

  function submit(agentId: string, entry: InboxEntry, text: string): Promise<Attempt> {
    return core.delivering(agentId, async (): Promise<Attempt> => {
      const agent = liveAgent(agentId)
      if (input.stopping() || !agent || agent.phase !== "ready" || !idleNow(agentId) || await input.held?.(agentId)) return "held"
      const saved = await queues.inbox.update(agentId, entry.item.key, value => { value.state = "submitting"; value.generation = agent.tuple.providerGeneration })
      if (!saved) return "gone"
      try {
        input.beforeSubmit?.(agent, saved)
        await core.submitAcp(agent.tuple, { submissionId: saved.submissionId, prompt: [{ type: "text", text }] })
      } catch (error) {
        if (agent.turns?.inspect(saved.submissionId)) return "accepted"
        input.log?.({ type: "message_submit_refused", agentId, ...describe(saved), message: errorText(error) })
        await setWaiting(agentId, saved)
        return "held"
      }
      return "accepted"
    })
  }

  async function deliver(agentId: string, entry: InboxEntry, mode: Mode): Promise<boolean> {
    const text = promptOf(entry)
    if (text === null) { await queues.inbox.remove(agentId, [entry.item.key]); return true }
    const agent = liveAgent(agentId)
    if (agent?.phase === "stopping") return false
    if (agent) backoff.delete(agentId)
    else if (!await revive(agentId, mode)) return false
    const attempt = await submit(agentId, entry, text)
    if (attempt === "accepted") await accept(agentId, entry)
    return attempt !== "held"
  }

  async function chain(agentId: string, mode: Mode, awaiting: boolean): Promise<void> {
    for (const entry of await queues.inbox.list(agentId)) if (entry.state === "submitting") await settle(agentId, entry, mode)
    if (awaiting) return
    const entries = await queues.inbox.list(agentId)
    prune(agentId, entries)
    for (const entry of entries) {
      if (input.stopping() || entry.state !== "waiting") return
      if (entry.item.key.kind === "approval") {
        const verdict = hold(agentId, entry)
        if (verdict === "wait") continue
        if (verdict === "drop") {
          input.log?.({ type: "message_notice_dropped", agentId, ...describe(entry) })
          await leave(agentId, entry)
          continue
        }
      }
      if (!await deliver(agentId, entry, mode)) return
    }
  }

  async function pass(mode: Mode): Promise<void> {
    if (input.stopping()) return
    const agentIds = await queues.inbox.agents()
    for (const agentId of holding.keys()) if (!agentIds.includes(agentId)) holding.delete(agentId)
    if (agentIds.length === 0) return
    const awaiting = new Set((await records.received.list()).filter(record => record.state === "awaiting").map(record => record.receiverAgentId))
    await Promise.all(agentIds.map(agentId => chain(agentId, mode, awaiting.has(agentId)).catch(error => input.log?.({ type: "message_delivery_failed", agentId, message: errorText(error) }))))
  }

  function begin(mode: Mode): Promise<void> {
    const current: Promise<void> = pass(mode).catch(error => input.log?.({ type: "message_delivery_failed", message: errorText(error) })).finally(() => { if (flight === current) flight = null })
    flight = current
    return current
  }

  function schedule(mode: Mode): Promise<void> {
    if (queued) {
      queued.mode.restores ||= mode.restores
      queued.mode.startup ||= mode.startup
      return queued.promise
    }
    if (!flight) return begin(mode)
    const next = { ...mode }
    const promise = flight.then(() => { queued = null; return begin(next) })
    queued = { mode: next, promise }
    return promise
  }

  return {
    run: options => schedule({ restores: options?.restores ?? false, startup: false }),
    start: () => schedule({ restores: false, startup: true }),
    idle: async () => { while (flight || queued) await (queued?.promise ?? flight) },
  }
}