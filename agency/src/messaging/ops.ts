import { randomUUID } from "node:crypto"
import type { JsonObject } from "../agent/session-config.js"
import { bridgeError } from "../bridge/protocol.js"
import type { BridgeContext } from "../bridge/server.js"
import { RequestError } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import type { MoveOutcome } from "./exchange.js"
import { parseFrom, parseItem, parseKey, type FromLabel, type ItemKey, type MessageItem } from "./model.js"

export const MESSAGE_OPS = ["message-hello", "message-outgoing", "message-store", "message-moved", "message-confirm", "message-offers"]
export type MessageHandlers = {
  hello?(value: JsonObject, context: BridgeContext): Promise<JsonObject>
  outgoing(): Promise<JsonObject>
  store(item: MessageItem, from: FromLabel): Promise<JsonObject>
  moved(outcomes: MoveOutcome[]): Promise<JsonObject>
  confirm(sourceHostId: string, keys: ItemKey[]): Promise<JsonObject>
  offers?(): Promise<JsonObject>
}

const LIST_LIMIT = 64, REASON_BYTES = 4096
const HOST_ID = /^[0-9a-f]{64}$/
const OUTCOME_STATES: readonly string[] = ["stored", "known", "dropped", "gone", "refused"]

const invalid = (): never => { throw new RequestError("INVALID", "invalid message request") }
const object = (raw: unknown): Record<string, unknown> => raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : invalid()
function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  const own = Object.keys(value)
  if (own.length !== keys.length || !keys.every(key => own.includes(key))) invalid()
}
const list = (raw: unknown): unknown[] => Array.isArray(raw) && raw.length <= LIST_LIMIT ? raw : invalid()

function parseOutcome(raw: unknown): MoveOutcome {
  const value = object(raw)
  exact(value, ["key", "state", "reason"])
  if (typeof value.state !== "string" || !OUTCOME_STATES.includes(value.state)) invalid()
  if (value.reason !== null && (typeof value.reason !== "string" || Buffer.byteLength(value.reason) > REASON_BYTES)) invalid()
  return { key: parseKey(value.key), state: value.state as MoveOutcome["state"], reason: value.reason as string | null }
}

async function perform(value: Record<string, unknown>, handlers: MessageHandlers, context: BridgeContext): Promise<JsonObject> {
  switch (value.op) {
    case "message-hello": return handlers.hello!(value as JsonObject, context)
    case "message-outgoing": exact(value, ["op"]); return handlers.outgoing()
    case "message-store": exact(value, ["op", "item", "from"]); return handlers.store(parseItem(value.item), parseFrom(value.from))
    case "message-moved": exact(value, ["op", "outcomes"]); return handlers.moved(list(value.outcomes).map(parseOutcome))
    case "message-confirm": {
      exact(value, ["op", "sourceHostId", "keys"])
      if (typeof value.sourceHostId !== "string" || !HOST_ID.test(value.sourceHostId)) invalid()
      return handlers.confirm(value.sourceHostId as string, list(value.keys).map(parseKey))
    }
    case "message-offers": exact(value, ["op"]); return handlers.offers!()
    default: return bridgeError("UNSUPPORTED_CAPABILITY")
  }
}

export async function answerMessageOp(payload: Record<string, unknown>, handlers: MessageHandlers, context: BridgeContext): Promise<LiveReply> {
  if (!MESSAGE_OPS.includes(String(payload.op)) || payload.op === "message-hello" && !handlers.hello || payload.op === "message-offers" && !handlers.offers) bridgeError("UNSUPPORTED_CAPABILITY")
  const requestId = randomUUID()
  try { return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: await perform(payload, handlers, context) as never } }
  catch (error) { return liveErrorReply({ requestId }, error) }
}