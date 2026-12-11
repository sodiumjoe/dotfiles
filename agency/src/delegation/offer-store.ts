import { permissionKey, type PermissionRef } from "../agent/permission-types.js"
import type { OfferSet } from "./offers.js"

export type OfferStore = { apply(set: OfferSet): boolean; get(parentAgentId: string): OfferSet | null; has(parentAgentId: string, ref: PermissionRef): boolean; children(parentAgentId: string): Set<string>; clear(reason: string): void; watch(listener: (parentAgentId: string, reason: string | null) => void): () => void }
type Held = { set: OfferSet; keys: Set<string> }

export function createOfferStore(): OfferStore {
  const held = new Map<string, Held>(), seen = new Map<string, Set<string>>(), listeners = new Set<(parentAgentId: string, reason: string | null) => void>()
  const notify = (parentAgentId: string, reason: string | null): void => { for (const listener of [...listeners]) try { listener(parentAgentId, reason) } catch {} }
  return {
    apply(set) {
      const prior = held.get(set.parentAgentId)
      if (prior && prior.set.generation === set.generation && set.seq <= prior.set.seq) return false
      held.set(set.parentAgentId, { set, keys: new Set(set.offers.map(offer => permissionKey(offer.ref))) })
      const children = seen.get(set.parentAgentId) ?? new Set<string>()
      for (const entry of [...set.offers, ...set.more]) children.add(entry.childId)
      seen.set(set.parentAgentId, children)
      notify(set.parentAgentId, null)
      return true
    },
    get: parentAgentId => held.get(parentAgentId)?.set ?? null,
    has: (parentAgentId, ref) => held.get(parentAgentId)?.keys.has(permissionKey(ref)) ?? false,
    children: parentAgentId => new Set(seen.get(parentAgentId)),
    clear(reason) {
      for (const [parentAgentId, value] of held) {
        held.set(parentAgentId, { set: { ...value.set, offers: [], more: [] }, keys: new Set() })
        notify(parentAgentId, reason)
      }
    },
    watch(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}