import type { HostEnrollment } from "./inventory.js"
import type { RemoteListing, RemoteListingSource } from "./remote-listing.js"
import { parseRosterRow, type RosterRow } from "../live/roster.js"

export type RemoteHost = { hostId: string; hostname: string; name: string | null; state: "connecting" | "online" | "offline" | "outdated"; since: number | null; handlerGeneration: string | null; agents: RosterRow[]; error: string | null }
type Entry = { host: RemoteHost; stopped: boolean; kept: boolean }

export function createRemoteRosters(input: {
  list(): Promise<HostEnrollment[]>
  wait(hostId: string, after: string | null, waitMs: number): Promise<string>
  read(hostId: string): Promise<{ handlerGeneration: string; agents: RosterRow[] }>
  listing?: RemoteListingSource
  forget?(hostId: string): Promise<void>
  log?(event: { type: string } & Record<string, unknown>): void
  onChange?(hostId: string): void
  intervalMs?: number
  waitMs?: number
  refreshMs?: number
  backoffMs?: number
  maxBackoffMs?: number
  listEveryMs?: number
  listGapMs?: number
  outdatedRetryMs?: number
}): { hosts(): RemoteHost[]; settled(timeoutMs: number): Promise<void>; close(): void } {
  const intervalMs = input.intervalMs ?? 5000, waitMs = input.waitMs ?? 8000, refreshMs = input.refreshMs ?? 60000
  const backoffMs = input.backoffMs ?? 5000, maxBackoffMs = input.maxBackoffMs ?? 300000
  const listEveryMs = input.listEveryMs ?? 3600000, listGapMs = input.listGapMs ?? 60000, outdatedRetryMs = input.outdatedRetryMs ?? 60000
  const entries = new Map<string, Entry>()
  const waiters = new Set<() => void>()
  let closed = false, timer: NodeJS.Timeout | undefined, inventoried = false, reviewed = !input.listing
  const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref() })
  const gone = (entry: Entry) => closed || entry.stopped
  const changed = (hostId: string) => { try { input.onChange?.(hostId) } catch {} }
  const isSettled = (): boolean => closed || inventoried && (reviewed || entries.size === 0) && [...entries.values()].every(entry => entry.host.state !== "connecting")
  const check = (): void => { if (isSettled()) for (const wake of [...waiters]) wake() }
  async function run(entry: Entry): Promise<void> {
    let after: string | null = null, readAt = 0, failures = 0
    while (!gone(entry)) {
      try {
        const revision = await input.wait(entry.host.hostId, after, waitMs)
        if (gone(entry)) return
        if (revision !== after || Date.now() - readAt >= refreshMs) {
          const list = await input.read(entry.host.hostId)
          if (gone(entry)) return
          let agents: RosterRow[]
          try { agents = list.agents.map(parseRosterRow) } catch { throw new Error("INVALID_HOST_REPLY") }
          entry.host = { ...entry.host, handlerGeneration: list.handlerGeneration, agents }
          readAt = Date.now()
        }
        entry.host = { ...entry.host, state: "online", since: null, error: null }
        check()
        if (revision !== after) changed(entry.host.hostId)
        after = revision
        failures = 0
      } catch (error) {
        if (gone(entry)) return
        const message = error instanceof Error ? error.message : String(error), was = entry.host.state
        after = null
        if (message === "UNSUPPORTED_CAPABILITY") {
          entry.host = { ...entry.host, state: "outdated", since: null, error: message }
          check()
          if (was === "online") changed(entry.host.hostId)
          await sleep(outdatedRetryMs)
          continue
        }
        failures++
        entry.host = { ...entry.host, state: "offline", since: was === "offline" ? entry.host.since : Date.now(), error: message }
        check()
        if (was === "online") changed(entry.host.hostId)
        await sleep(Math.min(backoffMs * 2 ** (failures - 1), maxBackoffMs))
      }
    }
  }
  const domain = (hostname: string) => hostname.includes(".") ? hostname.slice(hostname.indexOf(".") + 1) : null
  async function review(listing: RemoteListing | null): Promise<void> {
    const vouched = new Set([...entries.values()].filter(entry => listing?.names.has(entry.host.hostname)).map(entry => domain(entry.host.hostname)).filter(value => value !== null))
    for (const [hostId, entry] of [...entries]) {
      const host = entry.host
      if (listing?.names.has(host.hostname)) {
        const name = listing.names.get(host.hostname) ?? null
        entry.host = { ...host, name }
        if (name !== host.name) changed(hostId)
      }
      if (!listing?.complete || entry.kept || host.state !== "offline" || host.since === null || host.since >= listing.at || listing.names.has(host.hostname) || !vouched.has(domain(host.hostname) ?? "")) continue
      input.log?.({ type: "remote_host_deleted", hostId, hostname: host.hostname, name: entry.host.name, since: host.since, agents: host.agents.map(row => row.agentId) })
      try {
        await input.forget?.(hostId)
        entry.stopped = true; entries.delete(hostId)
      } catch (error) {
        entry.kept = true
        input.log?.({ type: "remote_host_forget_failed", hostId, message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  function requestListing(): void {
    if (!input.listing || entries.size === 0) return
    const attempted = input.listing.attemptedAt() ?? 0
    const due = [...entries.values()].some(entry => entry.host.state === "offline" && entry.host.since! >= attempted)
    input.listing.request(due ? listGapMs : listEveryMs)
  }
  async function tick(): Promise<void> {
    if (closed) return
    try {
      const listed = await input.list()
      if (closed) return
      const enrolled = new Set(listed.map(host => host.hostId))
      for (const [hostId, entry] of entries) if (!enrolled.has(hostId)) { entry.stopped = true; entries.delete(hostId) }
      for (const enrollment of listed) {
        if (entries.has(enrollment.hostId)) continue
        const entry: Entry = { host: { hostId: enrollment.hostId, hostname: enrollment.hostname, name: null, state: "connecting", since: null, handlerGeneration: null, agents: [], error: null }, stopped: false, kept: false }
        entries.set(enrollment.hostId, entry)
        void run(entry)
      }
      inventoried = true
      const listing = input.listing?.latest() ?? null
      await review(listing)
      if (closed) return
      if (listing !== null) reviewed = true
      check()
      requestListing()
    } catch {}
    if (!closed) { timer = setTimeout(() => void tick(), intervalMs); timer.unref() }
  }
  void tick()
  return {
    hosts: () => [...entries.values()].map(entry => structuredClone(entry.host)).sort((a, b) => a.hostname.localeCompare(b.hostname)),
    settled: timeoutMs => new Promise<void>(resolve => {
      if (isSettled()) { resolve(); return }
      const wake = (): void => { clearTimeout(deadline); waiters.delete(wake); resolve() }
      const deadline = setTimeout(wake, timeoutMs)
      deadline.unref()
      waiters.add(wake)
    }),
    close() { closed = true; if (timer) clearTimeout(timer); check() },
  }
}