import { join } from "node:path"
import type { JsonObject } from "../agent/session-config.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import { RequestError, clipMessage } from "../live/errors.js"
import type { MoveOutcome, StoreResult } from "./exchange.js"
import { createJsonFiles } from "./files.js"
import { CHILDREN_REFUSED, FOREIGN_SEND, STORE_TIMEOUT_MS, hostRemoved, itemDestination, itemSource, olderHost, parseItem, parseKey, poolUnknown, unreachable, type FromLabel, type ItemKey, type MessageItem } from "./model.js"
import type { Removals } from "./removals.js"

export type Mover = { changed(hostId: string): void; tick(): void; forward(item: MessageItem, sourceHostId: string): Promise<StoreResult | "pending">; supports(hostId: string): boolean; empty(hostId: string): boolean | null; ready(): Promise<void>; settled(): Promise<void> }
export type MoverInput = {
  root: string
  hostId: string
  hosts(): RemoteHost[]
  enrolled(): Promise<string[]>
  request(hostId: string, payload: JsonObject, signal?: AbortSignal): Promise<JsonObject>
  messageLabel(hostId: string, agentId: string): Promise<FromLabel>
  hostLabel(hostId: string): string
  poolStatus(hostId: string): boolean | null
  removals: Removals
  settled(): Promise<void>
  supported?(hostId: string): void
  now?(): number
  log?(event: { type: string } & Record<string, unknown>): void
}

type Support = { state: "yes" | "no"; generation: string | null }
type Verdict = { type: "removed" | "refused" | "offline" | "older" | "unknown"; reason: string } | { type: "ready" }
type Settled = { outcome: MoveOutcome; confirm: boolean } | "wait"
type Runner = { again: boolean; done: Promise<void> }

const BATCH = 64, REMOVED_LIMIT = 1024
const STORE_STATES: readonly string[] = ["stored", "known", "dropped", "gone"]
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)
const unsupported = (error: unknown): boolean => !(error instanceof RequestError) && error instanceof Error && error.message === "UNSUPPORTED_CAPABILITY"
const towardSender = (item: MessageItem): boolean => item.key.kind === "reply" || item.key.kind === "approval"
const producer = (item: MessageItem): string => towardSender(item) ? item.receiver.agentId : item.key.senderAgentId
const destinationName = (item: MessageItem): string => { const party = itemDestination(item); return party.hostId + ":" + party.agentId }
const describe = (key: ItemKey): Record<string, unknown> => ({ messageId: key.messageId, kind: key.kind, n: key.n })
const batches = <T>(values: T[]): T[][] => Array.from({ length: Math.ceil(values.length / BATCH) }, (_, index) => values.slice(index * BATCH, (index + 1) * BATCH))
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function storeResult(answer: JsonObject): StoreResult {
  if (typeof answer.state !== "string" || !STORE_STATES.includes(answer.state) || answer.reason !== null && typeof answer.reason !== "string") throw new Error("INVALID_HOST_REPLY")
  return { state: answer.state as StoreResult["state"], reason: answer.reason === null ? null : clipMessage(answer.reason) }
}

export function createMover(input: MoverInput): Mover {
  const own = input.hostId, log = input.log
  const seen = new Map<string, boolean>(), epoch = new Map<string, number>(), marks = new Map<string, string>(), support = new Map<string, Support>(), empties = new Map<string, boolean>()
  const flights = new Set<Promise<unknown>>()
  const poolFiles = createJsonFiles(join(input.root, "messages"), { sweep: false })
  let pools: Promise<Map<string, boolean>> | undefined, readiness: Promise<void> | undefined

  const track = <T>(work: Promise<T>): Promise<T> => {
    flights.add(work)
    void work.then(() => flights.delete(work), () => flights.delete(work))
    return work
  }
  const host = (hostId: string): RemoteHost | undefined => input.hosts().find(value => value.hostId === hostId)
  const label = (hostId: string): string => input.hostLabel(hostId)
  const supportState = (hostId: string): "yes" | "no" | "unknown" => {
    if (hostId === own) return "yes"
    const known = support.get(hostId)
    return known && known.generation === (host(hostId)?.handlerGeneration ?? null) ? known.state : "unknown"
  }
  const online = (hostId: string): boolean => host(hostId)?.state === "online"
  const call = (hostId: string, payload: JsonObject): Promise<JsonObject> => {
    const signal = AbortSignal.timeout(STORE_TIMEOUT_MS)
    return new Promise<JsonObject>((resolve, reject) => {
      const abort = (): void => reject(new Error("BRIDGE_TIMEOUT"))
      signal.addEventListener("abort", abort, { once: true })
      input.request(hostId, payload, signal).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    })
  }

  const loadPools = (): Promise<Map<string, boolean>> => pools ??= poolFiles.read<unknown>("pools").then(value => {
    const found = new Map<string, boolean>()
    if (object(value) && value.version === 1 && object(value.hosts)) for (const [hostId, pool] of Object.entries(value.hosts)) if (typeof pool === "boolean") found.set(hostId, pool)
    return found
  }, () => new Map<string, boolean>())
  const savePools = (known: Map<string, boolean>): Promise<void> => poolFiles.queued("pools", () => poolFiles.write("pools", { version: 1, hosts: Object.fromEntries(known) }))
    .catch(error => log?.({ type: "message_pools_failed", message: errorText(error) }))
  async function poolOf(hostId: string): Promise<boolean | null> {
    if (hostId === own) return false
    const status = input.poolStatus(hostId), known = await loadPools()
    if (status === null) return known.get(hostId) ?? null
    if (known.get(hostId) !== status) { known.set(hostId, status); await savePools(known) }
    return status
  }
  async function prunePools(enrolled: Set<string>): Promise<void> {
    const known = await loadPools()
    let changed = false
    for (const hostId of [...known.keys()]) if (!enrolled.has(hostId)) { known.delete(hostId); changed = true }
    if (changed) await savePools(known)
  }

  function runner(name: string, work: (hostId: string) => Promise<void>): (hostId: string) => Promise<void> {
    const running = new Map<string, Runner>()
    return hostId => {
      const current = running.get(hostId)
      if (current) { current.again = true; return current.done }
      const state: Runner = { again: false, done: Promise.resolve() }
      state.done = track((async () => {
        try {
          do {
            state.again = false
            try { await work(hostId) } catch (error) { log?.({ type: "message_" + name + "_failed", hostId, message: errorText(error) }) }
          } while (state.again)
        } finally { running.delete(hostId) }
      })())
      running.set(hostId, state)
      return state.done
    }
  }

  const readmit = async (hostIds: string[]): Promise<void> => {
    const back = hostIds.filter(hostId => input.removals.has(hostId))
    if (back.length === 0) return
    try {
      await input.removals.readmit(back)
      log?.({ type: "message_hosts_readmitted", hostIds: back })
    } catch (error) { log?.({ type: "message_readmit_failed", hostIds: back, message: errorText(error) }) }
  }

  const hello = runner("hello", async hostId => {
    const value = host(hostId)
    if (hostId === own || value?.state !== "online") return
    const generation = value.handlerGeneration
    try {
      const answer = await call(hostId, { op: "message-hello", hubHostId: own, pool: await poolOf(hostId), removed: input.removals.list().slice(-REMOVED_LIMIT) })
      const known = support.get(hostId), turned = known?.state !== "yes" || known.generation !== generation
      support.set(hostId, { state: "yes", generation })
      if (typeof answer.empty === "boolean") empties.set(hostId, answer.empty)
      await readmit([hostId])
      if (turned) try { input.supported?.(hostId) } catch (error) { log?.({ type: "message_supported_failed", hostId, message: errorText(error) }) }
    } catch (error) {
      if (unsupported(error)) { support.set(hostId, { state: "no", generation }); return }
      log?.({ type: "message_hello_failed", hostId, message: errorText(error) })
    }
  })
  const wantsHello = (hostId: string): boolean => hostId !== own && online(hostId) && supportState(hostId) !== "no"

  function observe(hostId: string): boolean {
    const value = host(hostId), up = value?.state === "online"
    if (up && seen.get(hostId) !== true) epoch.set(hostId, (epoch.get(hostId) ?? 0) + 1)
    seen.set(hostId, up)
    if (!up) return false
    const mark = epoch.get(hostId) + ":" + (value.handlerGeneration ?? "")
    if (marks.get(hostId) === mark) return false
    marks.set(hostId, mark)
    return true
  }

  async function poolRefusal(source: string, destination: string): Promise<string | null> {
    const status = [[source, await poolOf(source)], [destination, await poolOf(destination)]] as const
    if (status.some(([, pool]) => pool === true)) return CHILDREN_REFUSED
    const unknown = status.find(([, pool]) => pool === null)
    return unknown ? poolUnknown(label(unknown[0])) : null
  }

  async function classify(item: MessageItem, source: string): Promise<Verdict> {
    const destination = itemDestination(item).hostId
    const refusal = async (): Promise<Verdict | null> => {
      const refused = item.key.kind === "request" ? await poolRefusal(source, destination) : null
      return refused === null ? null : { type: "refused", reason: refused }
    }
    if (destination === own) return await refusal() ?? { type: "ready" }
    const value = host(destination)
    if (input.removals.has(destination) || !value && !(await input.enrolled()).includes(destination)) return { type: "removed", reason: hostRemoved(label(destination)) }
    if (!value) return { type: "offline", reason: unreachable(label(destination)) }
    const refused = await refusal()
    if (refused !== null) return refused
    if (value.state === "offline" || value.state === "connecting") return { type: "offline", reason: unreachable(label(destination)) }
    const state = supportState(destination)
    if (value.state === "outdated" || state === "no") return { type: "older", reason: olderHost(label(destination)) }
    return state === "unknown" ? { type: "unknown", reason: unreachable(label(destination)) } : { type: "ready" }
  }

  async function store(item: MessageItem, source: string): Promise<StoreResult> {
    const from = await input.messageLabel(source, producer(item))
    return storeResult(await call(itemDestination(item).hostId, { op: "message-store", item: item as unknown as JsonObject, from }))
  }

  async function settle(item: MessageItem, source: string): Promise<Settled> {
    const verdict = await classify(item, source)
    if (verdict.type === "removed") {
      if (item.key.kind === "request") return { outcome: { key: item.key, state: "refused", reason: verdict.reason }, confirm: false }
      log?.({ type: "message_reply_dropped", ...describe(item.key), sourceHostId: source, reason: verdict.reason })
      return { outcome: { key: item.key, state: "dropped", reason: verdict.reason }, confirm: false }
    }
    if (verdict.type === "refused") return { outcome: { key: item.key, state: "refused", reason: verdict.reason }, confirm: false }
    if (verdict.type !== "ready") return "wait"
    try {
      const result = await store(item, source)
      return { outcome: { key: item.key, ...result }, confirm: result.state !== "gone" }
    } catch (error) {
      if (!(error instanceof RequestError) || error.code === "BUSY" || error.code === "UNAVAILABLE" || error.code === "FAILED") return "wait"
      return { outcome: { key: item.key, state: "refused", reason: clipMessage(error.message) }, confirm: false }
    }
  }

  const pass = runner("move", async source => {
    await ready()
    if (source !== own && !(online(source) && supportState(source) === "yes")) return
    let answer: JsonObject
    try { answer = await call(source, { op: "message-outgoing" }) } catch (error) {
      log?.({ type: "message_move_failed", hostId: source, op: "message-outgoing", message: errorText(error) })
      return
    }
    if (typeof answer.empty === "boolean") empties.set(source, answer.empty)
    const outcomes: MoveOutcome[] = [], groups = new Map<string, MessageItem[]>(), moved = new Map<string, ItemKey[]>()
    for (const raw of Array.isArray(answer.items) ? answer.items : []) {
      let item: MessageItem | null = null
      try { item = parseItem(raw) } catch {}
      if (item && itemSource(item) === source) { const name = destinationName(item); groups.set(name, [...groups.get(name) ?? [], item]); continue }
      let key: ItemKey | null = null
      try { key = parseKey(object(raw) ? raw.key : null) } catch {}
      log?.({ type: "message_item_forged", sourceHostId: source, ...(key ? describe(key) : {}) })
      if (key) outcomes.push({ key, state: "dropped", reason: null })
    }
    await Promise.all([...groups.values()].map(async group => {
      for (const item of group) {
        let result: Settled
        try { result = await settle(item, source) } catch (error) {
          log?.({ type: "message_move_failed", hostId: source, ...describe(item.key), message: errorText(error) })
          return
        }
        if (result === "wait") return
        outcomes.push(result.outcome)
        if (result.confirm) { const destination = itemDestination(item).hostId; moved.set(destination, [...moved.get(destination) ?? [], item.key]) }
      }
    }))
    const marked = new Set<ItemKey>()
    for (const batch of batches(outcomes)) {
      try { await call(source, { op: "message-moved", outcomes: batch as unknown as JsonObject[] }) } catch (error) {
        log?.({ type: "message_move_failed", hostId: source, op: "message-moved", message: errorText(error) })
        break
      }
      for (const outcome of batch) marked.add(outcome.key)
    }
    for (const [destination, keys] of moved) {
      for (const batch of batches(keys.filter(key => marked.has(key)))) {
        void track(call(destination, { op: "message-confirm", sourceHostId: source, keys: batch as unknown as JsonObject[] }).catch(error => log?.({ type: "message_confirm_failed", hostId: destination, sourceHostId: source, message: errorText(error) })))
      }
    }
  })

  const passAll = (): void => {
    void pass(own)
    for (const value of input.hosts()) if (value.hostId !== own && online(value.hostId) && supportState(value.hostId) === "yes") void pass(value.hostId)
  }

  function ready(): Promise<void> {
    readiness ??= track((async () => {
      try { await input.settled() } catch (error) { log?.({ type: "message_ready_failed", message: errorText(error) }) }
      const round = input.hosts().map(value => value.hostId).filter(hostId => { observe(hostId); return wantsHello(hostId) })
      await Promise.all(round.map(hostId => hello(hostId)))
    })())
    return readiness
  }

  return {
    changed(hostId) {
      if (hostId === own) { void pass(own); return }
      if (observe(hostId) && wantsHello(hostId)) { void track(hello(hostId).then(passAll)); return }
      void pass(hostId)
    },
    tick() {
      void track((async () => {
        await ready()
        try {
          const enrolled = new Set(await input.enrolled())
          await prunePools(enrolled)
          for (const map of [seen, epoch, marks, support, empties]) for (const hostId of [...map.keys()]) if (!enrolled.has(hostId)) map.delete(hostId)
          await readmit(input.hosts().filter(value => enrolled.has(value.hostId) && value.state === "online").map(value => value.hostId))
        } catch (error) { log?.({ type: "message_prune_failed", message: errorText(error) }) }
        const round = input.hosts().map(value => value.hostId).filter(hostId => { observe(hostId); return wantsHello(hostId) })
        await Promise.all(round.map(hostId => hello(hostId)))
        passAll()
      })())
    },
    async forward(item, sourceHostId) {
      await ready()
      if (itemSource(item) !== sourceHostId) throw new RequestError("INVALID", FOREIGN_SEND)
      let verdict = await classify(item, sourceHostId)
      if (verdict.type === "unknown") {
        await hello(itemDestination(item).hostId)
        verdict = await classify(item, sourceHostId)
      }
      if (verdict.type === "removed" || verdict.type === "refused") throw new RequestError("INVALID", verdict.reason)
      if (verdict.type === "offline" || verdict.type === "older") throw new RequestError("UNAVAILABLE", verdict.reason)
      if (verdict.type === "unknown") return "pending"
      try { return await store(item, sourceHostId) } catch (error) {
        if (error instanceof RequestError) throw error
        return "pending"
      }
    },
    supports: hostId => supportState(hostId) === "yes",
    empty: hostId => empties.get(hostId) ?? null,
    ready,
    async settled() {
      while (flights.size > 0) await Promise.allSettled([...flights])
    },
  }
}