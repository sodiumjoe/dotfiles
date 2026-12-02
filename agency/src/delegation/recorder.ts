import type { ConversationListener, ConversationObservation, ConversationEvent } from "../agent/conversation.js"
import type { JsonObject } from "../agent/session-config.js"
import type { OutboxStore } from "./outbox.js"

const NOTE = "(the start of this answer was not retained)\n\n"

export function recordTurns(input: { childId: string; conversation: { observe(listener: ConversationListener): ConversationObservation }; outbox: OutboxStore; running(): string | null; changed(): void; log?(event: { type: string } & Record<string, unknown>): void }): { close(): void } {
  const open = new Map<string, { text: string; gap: boolean }>()
  const latest = () => [...open.values()].at(-1)
  const write = (operation: Promise<boolean>): void => {
    void operation.then(changed => { if (changed) input.changed() }, error => input.log?.({ type: "outbox_write_failed", childId: input.childId, message: error instanceof Error ? error.message : String(error) })).catch(() => undefined)
  }
  const take = (turn: { text: string; gap: boolean }, event: ConversationEvent): void => {
    if (event.kind !== "update" || event.replay) return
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
  const finish = (submissionId: string, state: "answer" | "failed" | "interrupted", stopReason: string | null, failure: string | null): void => {
    const turn = open.get(submissionId)
    if (!turn) return
    open.delete(submissionId)
    write(input.outbox.append(input.childId, { submissionId, state, stopReason, failure, text: turn.text }).then(() => true))
  }
  const opened = (submissionId: string): void => write(input.outbox.update(input.childId, outbox => { outbox.open = submissionId }).then(() => false))
  let seeded: string | null = null
  write(input.outbox.read(input.childId).then(outbox => {
    if (outbox?.open && outbox.open !== input.running() && outbox.open !== seeded) return input.outbox.append(input.childId, { submissionId: outbox.open, state: "interrupted", stopReason: null, failure: null, text: "" }).then(() => true)
    return false
  }))
  const observation = input.conversation.observe(notification => {
    if (notification.kind === "closed") { for (const submissionId of [...open.keys()]) finish(submissionId, "interrupted", null, null); return }
    const event = notification.event
    const current = latest()
    if (event.kind === "submitted") {
      open.set(event.submissionId, { text: "", gap: false })
      opened(event.submissionId)
    } else if (event.kind === "update" && current) take(current, event)
    else if (event.kind === "turn" && (event.state === "completed" || event.state === "failed")) {
      finish(event.submissionId, event.state === "failed" ? "failed" : "answer", event.stopReason, event.failure?.code ?? null)
    }
  })
  const { events, currentTurn } = observation.snapshot
  if (currentTurn && (currentTurn.state === "accepted" || currentTurn.state === "running")) {
    const id = currentTurn.submissionId, start = events.findIndex(event => event.kind === "submitted" && event.submissionId === id)
    const from = start >= 0 ? start + 1 : events.findLastIndex(event => (event.kind === "submitted" || event.kind === "turn") && event.submissionId !== id) + 1
    const turn = { text: start >= 0 ? "" : NOTE, gap: false }
    for (const event of events.slice(from)) take(turn, event)
    seeded = id
    open.set(id, turn)
    opened(id)
  }
  return { close: () => observation.close() }
}