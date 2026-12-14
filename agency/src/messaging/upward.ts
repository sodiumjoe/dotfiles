import { randomUUID } from "node:crypto"
import type { JsonObject } from "../agent/session-config.js"
import type { HostRole } from "../hosts/role.js"
import { REQUEST_CODES, RequestError, clipMessage, type RequestCode } from "../live/errors.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import { NOT_CONNECTED, OLD_LAPTOP } from "../names/naming.js"
import type { StoreResult } from "./exchange.js"
import { FOREIGN_SEND, NOT_HUB, UPWARD_TIMEOUT_MS, parseItem, type MessageItem } from "./model.js"

export type UpwardRelay = { owners(): number; identified(): boolean; upward(payload: JsonObject, signal: AbortSignal, channel: string): Promise<unknown> }

const STORE_STATES: readonly string[] = ["stored", "known", "dropped", "gone"]
const invalid = (): never => { throw new RequestError("INVALID", "invalid message request") }
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function parseSend(payload: unknown): MessageItem {
  if (!object(payload)) return invalid()
  const keys = Object.keys(payload)
  if (keys.length !== 2 || payload.op !== "send" || !Object.hasOwn(payload, "item")) return invalid()
  const item = parseItem(payload.item)
  if (item.key.kind !== "request") return invalid()
  return item
}

export async function answerMessageUpward(payload: unknown, sourceHostId: string, input: { role(): Promise<HostRole>; forward(item: MessageItem, sourceHostId: string): Promise<StoreResult | "pending"> }): Promise<LiveReply> {
  const requestId = randomUUID()
  try {
    if (await input.role() !== "hub") throw new RequestError("UNAVAILABLE", NOT_HUB)
    const item = parseSend(payload)
    if (item.key.senderHostId !== sourceHostId) throw new RequestError("INVALID", FOREIGN_SEND)
    const result = await input.forward(item, sourceHostId)
    return { protocol: REQUEST_PROTOCOL, requestId, ok: true, result: (result === "pending" ? { state: "pending" } : { state: result.state, reason: result.reason }) as never }
  } catch (error) { return liveErrorReply({ requestId }, error) }
}

function upwardResult(reply: unknown): StoreResult | "pending" {
  if (!object(reply)) return "pending"
  if (reply.ok === false) {
    const failure = reply.error
    if (object(failure) && typeof failure.code === "string" && (REQUEST_CODES as readonly string[]).includes(failure.code) && typeof failure.message === "string") throw new RequestError(failure.code as RequestCode, clipMessage(failure.message))
    return "pending"
  }
  const result = reply.ok === true ? reply.result : null
  if (object(result) && result.state === "pending") return "pending"
  if (!object(result) || typeof result.state !== "string" || !STORE_STATES.includes(result.state) || result.reason !== null && typeof result.reason !== "string") return "pending"
  return { state: result.state as StoreResult["state"], reason: result.reason === null ? null : clipMessage(result.reason) }
}

export async function sendUpward(item: MessageItem, relay: UpwardRelay): Promise<StoreResult | "pending"> {
  if (relay.owners() === 0) throw new RequestError("UNAVAILABLE", NOT_CONNECTED)
  let reply: unknown
  try { reply = await relay.upward({ op: "send", item: item as unknown as JsonObject }, AbortSignal.timeout(UPWARD_TIMEOUT_MS), "message") } catch (error) {
    if (error instanceof RequestError) throw error
    if (error instanceof Error && error.message === "UNSUPPORTED_CAPABILITY") throw new RequestError("UNAVAILABLE", OLD_LAPTOP)
    return "pending"
  }
  return upwardResult(reply)
}