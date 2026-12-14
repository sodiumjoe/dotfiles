import { permissionKey, type PermissionOffer } from "../agent/permission-types.js"
import { reduceOffer, type ChildOffer } from "../delegation/offers.js"
import type { LiveCore } from "../live/core.js"
import type { Exchange } from "./exchange.js"
import type { Party } from "./model.js"
import type { ReceivedRecord, Records } from "./records.js"

export type MessageOfferRow = { messageId: string; sender: Party; receiverAgentId: string; offer: ChildOffer }
export type Attribution = { scan(): Promise<void>; offers(): Promise<{ handlerGeneration: string; rows: MessageOfferRow[] }>; pending(messageId: string): Promise<number> }

const KEPT = 256

export function createAttribution(input: { core: LiveCore; records: Records; exchange: Exchange }): Attribution {
  const { core, records, exchange } = input
  let tail: Promise<void> = Promise.resolve(), queued: Promise<void> | null = null

  const latest = (agentId: string): string | undefined => {
    const running = core.liveAgents().find(agent => agent.agentId === agentId && agent.phase === "ready")?.running
    return running ? [...running].at(-1) : undefined
  }
  const counted = (pending: PermissionOffer[], record: ReceivedRecord): number => pending.filter(offer => record.attributed.includes(permissionKey(offer.ref))).length

  async function scanNow(): Promise<void> {
    const working = (await records.received.list()).filter(record => record.state === "working" && record.handling !== null)
    if (working.length === 0) return
    const { pending } = await core.permissions.snapshot()
    for (const offer of pending) {
      const agentId = offer.ref.target.agentId, submissionId = latest(agentId)
      if (submissionId === undefined) continue
      const record = working.find(value => value.receiverAgentId === agentId && value.handling === submissionId)
      const key = permissionKey(offer.ref)
      if (!record || record.attributed.includes(key)) continue
      let added = false
      const updated = await records.received.update(record.messageId, value => {
        if (value.state !== "working" || value.handling !== submissionId || value.attributed.includes(key)) return
        value.attributed = [...value.attributed, key].slice(-KEPT)
        value.notices += 1
        added = true
      })
      if (!added || !updated) continue
      working[working.indexOf(record)] = updated
      await exchange.notice(updated, counted(pending, updated))
    }
  }

  async function rows(): Promise<{ handlerGeneration: string; rows: MessageOfferRow[] }> {
    const open = (await records.received.list()).filter(record => record.state !== "closed")
    const snapshot = await core.permissions.snapshot(), found: MessageOfferRow[] = []
    for (const offer of snapshot.pending) {
      const key = permissionKey(offer.ref), agentId = offer.ref.target.agentId
      const record = open.find(value => value.receiverAgentId === agentId && value.attributed.includes(key))
      if (record) found.push({ messageId: record.messageId, sender: { ...record.sender }, receiverAgentId: agentId, offer: reduceOffer(offer) })
    }
    return { handlerGeneration: snapshot.handlerGeneration, rows: found }
  }

  return {
    scan() {
      if (queued) return queued
      const run = tail.then(() => { queued = null; return scanNow() })
      queued = run
      tail = run.then(() => undefined, () => undefined)
      return run
    },
    offers: rows,
    async pending(messageId) {
      const record = await records.received.get(messageId)
      if (!record || record.state === "closed" || record.attributed.length === 0) return 0
      return counted((await core.permissions.snapshot()).pending, record)
    },
  }
}