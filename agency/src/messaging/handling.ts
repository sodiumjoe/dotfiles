import type { ConversationEvent, ConversationNotification } from "../agent/conversation.js"
import type { JsonObject } from "../agent/session-config.js"
import type { LiveCore } from "../live/core.js"
import type { LiveAgent } from "../live/state.js"
import type { Exchange } from "./exchange.js"
import { TURN_INTERRUPTED, cutReply, turnFailed } from "./model.js"
import type { InboxEntry } from "./queues.js"
import type { ReceivedRecord, Records } from "./records.js"

export type Handling = { attach(agent: LiveAgent): void; expect(agentId: string, submissionId: string, entry: InboxEntry): void; scan(): void; hopOf(agentId: string): Promise<number>; held(agentId: string): Promise<boolean>; startup(): Promise<void>; flushed(): Promise<void>; close(): void }
export type HandlingInput = { core: LiveCore; records: Records; exchange: Exchange; now?(): number; log?(event: { type: string } & Record<string, unknown>): void }

type Turn = { submissionId: string; messageIds: string[]; text: string; gap: boolean; stopped: boolean; overlap: boolean }
type Ending = { kind: "completed"; stopReason: string | null } | { kind: "failed"; code: string } | { kind: "interrupted" }
type Observer = { agentId: string; turns: Map<string, Turn>; close(): void }

const OVERLAP_NOTE = "(the receiver was also prompted from an editor during this turn)"
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)

function take(turn: Turn, event: ConversationEvent): void {
  if (turn.stopped || event.kind !== "update" || event.replay) return
  const kind = event.update.sessionUpdate
  if (kind === "tool_call" || kind === "tool_call_update") turn.gap = true
  else if (kind === "agent_message_chunk") {
    const content = event.update.content as JsonObject | undefined
    if (content?.type === "text" && typeof content.text === "string") {
      if (turn.gap) turn.text = ""
      turn.gap = false
      turn.text += content.text
    }
  }
}

const replyText = (turn: Turn): string => !turn.overlap ? cutReply(turn.text) : turn.text ? cutReply(turn.text) + "\n\n" + OVERLAP_NOTE : OVERLAP_NOTE

export function createHandling(input: HandlingInput): Handling {
  const { core, records, exchange, log } = input
  const now = input.now ?? Date.now
  const stamp = (): string => new Date(now()).toISOString()
  const observers = new Map<string, Observer>(), expected = new Map<string, { agentId: string; entry: InboxEntry }>(), awaiting = new Map<string, Set<string>>()
  const chains = new Map<string, Promise<void>>(), work = new Set<Promise<void>>(), busy = new Map<string, number>()
  let closed = false, scanning = false, rescan = false

  function track(agentId: string, messageId: string, action: () => Promise<void>): void {
    const run = (chains.get(messageId) ?? Promise.resolve()).then(action).catch(error => log?.({ type: "message_handling_failed", agentId, messageId, message: errorText(error) }))
    chains.set(messageId, run)
    work.add(run)
    busy.set(agentId, (busy.get(agentId) ?? 0) + 1)
    void run.finally(() => {
      work.delete(run)
      if (chains.get(messageId) === run) chains.delete(messageId)
      const left = (busy.get(agentId) ?? 1) - 1
      if (left > 0) busy.set(agentId, left)
      else busy.delete(agentId)
    })
  }

  const hints = (agentId: string): Set<string> => {
    let found = awaiting.get(agentId)
    if (!found) awaiting.set(agentId, found = new Set())
    return found
  }

  async function reopen(messageId: string, state: "open" | "awaiting", submissionId: string | null): Promise<void> {
    const at = stamp()
    await records.received.update(messageId, value => {
      if (value.state === "closed" || submissionId !== null && value.handling !== submissionId) return
      value.state = state
      value.handling = null
      value.activityAt = at
    })
    core.touch()
  }

  async function finish(record: ReceivedRecord, turn: Turn | null, ending: Ending): Promise<void> {
    const { messageId } = record
    if (ending.kind === "completed") {
      if (record.repliedInTurn) return reopen(messageId, "open", record.handling)
      if (ending.stopReason === "cancelled") {
        await reopen(messageId, "awaiting", record.handling)
        hints(record.receiverAgentId).add(messageId)
        return
      }
      await exchange.respond(record, { text: replyText(turn!), final: true, status: "reply", stopReason: ending.stopReason })
      return
    }
    if (record.replies > 0) return reopen(messageId, "open", record.handling)
    if (ending.kind === "failed") await exchange.respond(record, { text: turnFailed(ending.code), final: true, status: "failed", stopReason: null })
    else await exchange.respond(record, { text: TURN_INTERRUPTED, final: true, status: "interrupted", stopReason: null })
  }

  function end(agentId: string, turn: Turn, ending: Ending): void {
    for (const messageId of turn.messageIds) track(agentId, messageId, async () => {
      const record = await records.received.get(messageId)
      if (!record || record.state === "closed" || record.handling !== turn.submissionId) return
      log?.({ type: "message_turn_ended", agentId, messageId, submissionId: turn.submissionId, ending: ending.kind })
      await finish(record, turn, ending)
    })
  }

  function open(observer: Observer, submissionId: string, messageIds: string[], from: "delivering" | "awaiting"): void {
    observer.turns.set(submissionId, { submissionId, messageIds, text: "", gap: false, stopped: false, overlap: false })
    for (const messageId of messageIds) track(observer.agentId, messageId, async () => {
      const at = stamp()
      await records.received.update(messageId, value => {
        if (value.state !== from) return
        value.state = "working"
        value.handling = submissionId
        value.repliedInTurn = false
        value.activityAt = at
      })
      core.touch()
    })
  }

  function forgetExpected(agentId: string): void {
    for (const [submissionId, value] of expected) if (value.agentId === agentId) expected.delete(submissionId)
  }

  function attach(agent: LiveAgent, working: ReceivedRecord[] = []): void {
    const generation = agent.tuple.providerGeneration
    if (closed || observers.has(generation)) return
    const observer: Observer = { agentId: agent.agentId, turns: new Map(), close: () => undefined }
    let stopping = false
    const detach = (): void => {
      if (observers.get(generation) === observer) observers.delete(generation)
      forgetExpected(agent.agentId)
      observer.close()
    }
    const listener = (notification: ConversationNotification): void => {
      if (notification.kind === "closed") {
        for (const turn of observer.turns.values()) end(agent.agentId, turn, { kind: "interrupted" })
        observer.turns.clear()
        detach()
        return
      }
      const event = notification.event
      if (event.kind === "lifecycle") { if (event.phase === "stopping") stopping = true; return }
      if (event.kind === "update") { for (const turn of observer.turns.values()) take(turn, event); return }
      if (event.kind === "submitted") {
        for (const turn of observer.turns.values()) if (turn.submissionId !== event.submissionId) { turn.stopped = true; turn.overlap = true }
        const entry = expected.get(event.submissionId)?.entry
        if (entry?.item.key.kind === "request") open(observer, event.submissionId, [entry.item.key.messageId], "delivering")
        else if (!entry && event.originConnectionId) {
          const waiting = awaiting.get(agent.agentId)
          if (waiting?.size) {
            open(observer, event.submissionId, [...waiting], "awaiting")
            awaiting.delete(agent.agentId)
          }
        }
        return
      }
      if (event.kind !== "turn" || (event.state !== "completed" && event.state !== "failed")) return
      expected.delete(event.submissionId)
      const turn = observer.turns.get(event.submissionId)
      if (!turn) return
      observer.turns.delete(event.submissionId)
      const ending: Ending = event.state === "completed" ? { kind: "completed", stopReason: event.stopReason } : stopping ? { kind: "interrupted" } : { kind: "failed", code: event.failure?.code ?? "FAILED" }
      end(agent.agentId, turn, ending)
    }
    try { observer.close = agent.conversation.observe(listener).close } catch { return }
    observers.set(generation, observer)
    for (const record of working) if (record.handling !== null && agent.running.has(record.handling)) observer.turns.set(record.handling, { submissionId: record.handling, messageIds: [record.messageId], text: "", gap: false, stopped: false, overlap: false })
  }

  async function scanNow(): Promise<void> {
    const pending = (await records.received.list()).filter(record => record.state === "working" || record.state === "awaiting")
    if (closed) return
    for (const record of pending) if (record.state === "awaiting") hints(record.receiverAgentId).add(record.messageId)
    for (const agent of core.liveAgents()) {
      if (agent.phase !== "ready") continue
      const own = pending.filter(record => record.receiverAgentId === agent.agentId)
      if (own.length > 0) attach(agent, own.filter(record => record.state === "working"))
    }
  }

  function scan(): void {
    if (closed) return
    const present = new Set(core.liveAgents().map(agent => agent.tuple.providerGeneration))
    for (const [generation, observer] of [...observers]) if (!present.has(generation)) { observers.delete(generation); observer.close() }
    if (scanning) { rescan = true; return }
    scanning = true
    void scanNow().catch(error => log?.({ type: "message_handling_failed", message: errorText(error) })).finally(() => {
      scanning = false
      if (rescan) { rescan = false; scan() }
    })
  }

  return {
    attach: agent => attach(agent),
    expect(agentId, submissionId, entry) { expected.set(submissionId, { agentId, entry }) },
    scan,
    async hopOf(agentId) {
      const running = core.liveAgents().find(agent => agent.agentId === agentId)?.running
      const latest = running ? [...running].at(-1) : undefined
      if (latest === undefined) return 0
      const entry = expected.get(latest)
      if (entry?.agentId === agentId) return entry.entry.item.hop + 1
      const record = (await records.received.list()).find(value => value.receiverAgentId === agentId && value.handling === latest)
      return record ? record.hop + 1 : 0
    },
    async held(agentId) {
      if (busy.has(agentId)) return true
      return (await records.received.list()).some(record => record.receiverAgentId === agentId && record.state === "awaiting")
    },
    async startup() {
      for (const record of await records.received.list()) {
        if (record.state !== "working") continue
        log?.({ type: "message_turn_ended", agentId: record.receiverAgentId, messageId: record.messageId, submissionId: record.handling, ending: "interrupted" })
        try { await finish(record, null, { kind: "interrupted" }) } catch (error) { log?.({ type: "message_handling_failed", agentId: record.receiverAgentId, messageId: record.messageId, message: errorText(error) }) }
      }
    },
    async flushed() {
      while (work.size > 0) await Promise.allSettled([...work])
    },
    close() {
      closed = true
      for (const observer of observers.values()) observer.close()
      observers.clear()
    },
  }
}