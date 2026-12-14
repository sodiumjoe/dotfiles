import { permissionKey } from "../agent/permission-types.js"
import type { JsonObject } from "../agent/session-config.js"
import { parseParentOffer, type ParentOffer } from "../delegation/offers.js"
import type { ParentLink } from "../delegation/outbox.js"
import type { RemoteHost } from "../hosts/remote-rosters.js"
import { RequestError } from "../live/errors.js"
import { isName } from "../names/store.js"

export type MessageOfferItem = { key: string; hostId: string; messageId: string; offer: ParentOffer }
export type MessageOffers = { read(hostId: string): Promise<void>; tick(): void; forget(): void; senders(): ParentLink[]; items(sender: ParentLink): MessageOfferItem[] }
export type MessageOffersInput = {
  hostId: string
  hosts(): RemoteHost[]
  supports(hostId: string): boolean
  request(hostId: string, payload: JsonObject): Promise<JsonObject>
  label(hostId: string): string
  name(hostId: string, agentId: string): Promise<string | null>
  changed(senders: ParentLink[], force: boolean): void
  log?(event: { type: string } & Record<string, unknown>): void
}
type Row = MessageOfferItem & { sender: ParentLink }
type Answer = { generation: string | null; rows: Row[] }
type Runner = { again: boolean; done: Promise<void> }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, HOST = /^[0-9a-f]{64}$/
const CLEARED: Answer = { generation: null, rows: [] }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const unsupported = (error: unknown): boolean => !(error instanceof RequestError) && error instanceof Error && error.message === "UNSUPPORTED_CAPABILITY"
const senderKey = (sender: ParentLink): string => sender.hostId + ":" + sender.agentId
const distinct = (senders: ParentLink[]): ParentLink[] => [...new Map(senders.map(sender => [senderKey(sender), sender])).values()]

export function createMessageOffers(input: MessageOffersInput): MessageOffers {
  const answers = new Map<string, Answer>(), running = new Map<string, Runner>()
  const reachable = (hostId: string): boolean => hostId === input.hostId || input.hosts().some(value => value.hostId === hostId && value.state === "online") && input.supports(hostId)
  const notify = (senders: ParentLink[], force: boolean): void => {
    if (!senders.length) return
    try { input.changed(distinct(senders), force) } catch {}
  }

  async function parse(hostId: string, reply: JsonObject): Promise<Answer> {
    if (typeof reply.omitted === "number" && reply.omitted > 0) input.log?.({ type: "message_offers_omitted", hostId, omitted: reply.omitted })
    const rows: Row[] = [], seen = new Set<string>(), names = new Map<string, Promise<string | null>>()
    for (const raw of Array.isArray(reply.offers) ? reply.offers : []) {
      if (!record(raw) || !record(raw.sender) || !record(raw.offer)) continue
      const { messageId, receiverAgentId, sender, offer } = raw, ref = offer.ref, target = record(ref) ? ref.target : null
      if (typeof sender.hostId !== "string" || !HOST.test(sender.hostId) || typeof sender.agentId !== "string" || !UUID.test(sender.agentId) || typeof receiverAgentId !== "string") continue
      if (!record(ref) || !record(target) || ref.hostId !== hostId || target.agentId !== receiverAgentId) continue
      if (!names.has(receiverAgentId)) names.set(receiverAgentId, input.name(hostId, receiverAgentId).catch(() => null))
      const name = await names.get(receiverAgentId)!
      let parsed: ParentOffer
      try { parsed = parseParentOffer({ ...offer, childId: receiverAgentId, box: input.label(hostId), messageId, ...(name !== null && isName(name) ? { childName: name } : {}) }) } catch { continue }
      const key = permissionKey(parsed.ref)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ key, hostId, messageId: parsed.messageId!, offer: parsed, sender: { hostId: sender.hostId, agentId: sender.agentId } })
    }
    return { generation: typeof reply.handlerGeneration === "string" ? reply.handlerGeneration : null, rows }
  }

  const apply = (hostId: string, next: Answer): void => {
    const previous = answers.get(hostId)
    answers.set(hostId, next)
    notify([...previous?.rows ?? [], ...next.rows].map(row => row.sender), previous === undefined || previous.generation !== next.generation)
  }

  async function readNow(hostId: string): Promise<void> {
    if (!reachable(hostId)) { apply(hostId, CLEARED); return }
    let reply: JsonObject
    try { reply = await input.request(hostId, { op: "message-offers" }) } catch (error) {
      if (unsupported(error)) apply(hostId, CLEARED)
      return
    }
    const next = await parse(hostId, reply)
    apply(hostId, reachable(hostId) ? next : CLEARED)
  }

  function read(hostId: string): Promise<void> {
    const current = running.get(hostId)
    if (current) { current.again = true; return current.done }
    const state: Runner = { again: false, done: Promise.resolve() }
    state.done = (async () => {
      try {
        do {
          state.again = false
          try { await readNow(hostId) } catch {}
        } while (state.again)
      } finally { running.delete(hostId) }
    })()
    running.set(hostId, state)
    return state.done
  }

  const forget = (): void => {
    const known = new Set(input.hosts().map(value => value.hostId)), gone: ParentLink[] = []
    for (const [hostId, answer] of answers) {
      if (hostId === input.hostId || known.has(hostId)) continue
      answers.delete(hostId)
      gone.push(...answer.rows.map(row => row.sender))
    }
    notify(gone, false)
  }

  return {
    read,
    forget,
    tick() {
      forget()
      const targets = new Set([input.hostId, ...answers.keys(), ...input.hosts().filter(value => value.state === "online" && input.supports(value.hostId)).map(value => value.hostId)])
      for (const hostId of targets) void read(hostId)
    },
    senders: () => distinct([...answers.values()].flatMap(answer => answer.rows.map(row => row.sender))),
    items: sender => [...answers.values()].flatMap(answer => answer.rows.filter(row => row.sender.hostId === sender.hostId && row.sender.agentId === sender.agentId).map(({ key, hostId, messageId, offer }) => ({ key, hostId, messageId, offer }))),
  }
}