import crypto, { createHash } from "node:crypto"
import { RequestError } from "../live/errors.js"
import { isName } from "../names/store.js"

export const MESSAGE_TEXT_BYTES = 262144, REPLY_CHARS = 65536, HOP_LIMIT = 8, INBOX_REQUESTS = 20, REPLY_BACKLOG = 20
export const EXPIRY_MS = 604800000, RETAIN_MS = 2592000000, APPROVAL_HOLD_MS = 300000, ITEM_BYTES = 786432
export const STORE_TIMEOUT_MS = 10000, UPWARD_TIMEOUT_MS = 30000, SEND_DEADLINE_MS = 35000, SEND_TIMEOUT_MS = 45000, READY_TIMEOUT_MS = 15000

export const NOT_HUB = "this Handler is not the laptop"
export const BAD_TARGET = "an agent is a canonical UUID or a name"
export const BAD_CALLER = "AGENCY_AGENT_ID is not an agent ID"
export const OUTSIDE_AGENT = "agy send, agy reply and agy messages must run inside an Agency agent"
export const CHILDREN_REFUSED = "delegation children cannot use messaging yet"
export const SELF_MESSAGE = "an agent cannot send a message to itself"
export const EMPTY_TEXT = "the message text on stdin is empty"
export const TEXT_TOO_LARGE = "the message text must be at most 262144 bytes"
export const ENCODED_TOO_LARGE = "the message is too large to send once encoded"
export const HOP_LIMIT_REACHED = "hop limit reached"
export const SENDER_CLOSED = "the sender closed this message"
export const ONLY_SENDER_CLOSES = "only the sender can close a message; reply with --final to close it"
export const BAD_MESSAGE_REF = "a message ID is a canonical UUID or its first 8 characters"
export const FOREIGN_SEND = "a devbox may only send for its own agents"
export const PRE_MESSAGES_HANDLER = "the running Agency Handler predates messaging; run agy restart"
export const UNAVAILABLE_MESSAGING = "messaging is unavailable"
export const RECEIVER_FORGOTTEN = "the receiver was forgotten"
export const SENDER_FORGOTTEN = "the sender was forgotten"
export const EXPIRED_REASON = "the message expired after 7 days without activity"
export const TURN_INTERRUPTED = "the receiver's Handler closed during its turn"
export const unreachable = (host: string): string => `host ${host} cannot be reached`
export const olderHost = (host: string): string => `host ${host} runs an older build; update this devbox`
export const inboxFull = (agentId: string, host: string): string => `the inbox of agent ${shortId(agentId)} on ${host} is full`
export const poolUnknown = (host: string): string => `the laptop cannot tell whether ${host} is a pool box, so messaging with its agents is refused`
export const notReceived = (ref: string): string => `message ${ref} is not one you received`
export const notSent = (ref: string): string => `message ${ref} is not one you sent`
export const ambiguousRef = (ref: string): string => `message ID prefix ${ref} matches more than one message; use the full ID`
export const senderGone = (messageId: string): string => `the sender of message ${shortId(messageId)} is gone`
export const alreadyClosed = (messageId: string): string => `message ${shortId(messageId)} is already closed`
export const unknownAgent = (agentId: string, host: string): string => `agent ${shortId(agentId)} is not known on ${host}`
export const restoreFailed = (reason: string): string => `the receiver could not be restored: ${reason}`
export const hostRemoved = (host: string): string => `host ${host} was removed`
export const turnFailed = (code: string): string => `the receiver's turn failed: ${code}`

export type Party = { hostId: string; agentId: string }
export type ItemKind = "request" | "reply" | "close" | "expired" | "approval"
export type ItemKey = { senderHostId: string; senderAgentId: string; messageId: string; kind: ItemKind; n: number }
export type ReplyStatus = "reply" | "failed" | "interrupted"
export type MessageItem = { key: ItemKey; receiver: Party; seq: number; createdAt: string; hop: number; nonce: string; text: string; final: boolean; status: ReplyStatus; stopReason: string | null; dropped: number; count: number }
export type FromLabel = { name: string | null; host: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HOST_ID = /^[0-9a-f]{64}$/
const NONCE = /^[0-9a-f]{8}$/
const KINDS: readonly ItemKind[] = ["request", "reply", "close", "expired", "approval"]
const STATUSES: readonly ReplyStatus[] = ["reply", "failed", "interrupted"]
const CUT_NOTE = "\n\n(reply cut at 65536 characters)"
const ALLOWANCE = 64

const invalid = (): never => { throw new RequestError("INVALID", "invalid message item") }
const record = (raw: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid()
  const own = Object.keys(raw)
  if (own.length !== keys.length || !keys.every(key => own.includes(key))) return invalid()
  return raw as Record<string, unknown>
}
const count = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid()

export const encodedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
export const keyString = (key: ItemKey): string => `${key.senderHostId}:${key.senderAgentId}:${key.messageId}:${key.kind}:${key.n}`
export const shortId = (value: string): string => value.slice(0, 8)

export function parseKey(raw: unknown): ItemKey {
  const value = record(raw, ["senderHostId", "senderAgentId", "messageId", "kind", "n"])
  const { senderHostId, senderAgentId, messageId, kind, n } = value
  if (typeof senderHostId !== "string" || !HOST_ID.test(senderHostId)) return invalid()
  if (typeof senderAgentId !== "string" || !UUID.test(senderAgentId)) return invalid()
  if (typeof messageId !== "string" || !UUID.test(messageId)) return invalid()
  if (typeof kind !== "string" || !KINDS.includes(kind as ItemKind)) return invalid()
  if (typeof n !== "number" || !Number.isSafeInteger(n)) return invalid()
  const numbered = kind === "reply" || kind === "approval"
  if (numbered ? n < 1 : n !== 0) return invalid()
  return { senderHostId, senderAgentId, messageId, kind: kind as ItemKind, n }
}

function parseParty(raw: unknown): Party {
  const value = record(raw, ["hostId", "agentId"])
  if (typeof value.hostId !== "string" || !HOST_ID.test(value.hostId) || typeof value.agentId !== "string" || !UUID.test(value.agentId)) return invalid()
  return { hostId: value.hostId, agentId: value.agentId }
}

export function parseItem(raw: unknown): MessageItem {
  const value = record(raw, ["key", "receiver", "seq", "createdAt", "hop", "nonce", "text", "final", "status", "stopReason", "dropped", "count"])
  const key = parseKey(value.key), receiver = parseParty(value.receiver)
  const hop = count(value.hop)
  if (hop > HOP_LIMIT) return invalid()
  if (typeof value.nonce !== "string" || !NONCE.test(value.nonce)) return invalid()
  if (typeof value.text !== "string" || !value.text.isWellFormed() || Buffer.byteLength(value.text) > MESSAGE_TEXT_BYTES || value.text.includes(value.nonce)) return invalid()
  if (typeof value.createdAt !== "string" || typeof value.final !== "boolean") return invalid()
  if (typeof value.status !== "string" || !STATUSES.includes(value.status as ReplyStatus)) return invalid()
  if (value.stopReason !== null && (typeof value.stopReason !== "string" || Buffer.byteLength(value.stopReason) > 64)) return invalid()
  const item: MessageItem = { key, receiver, seq: count(value.seq), createdAt: value.createdAt, hop, nonce: value.nonce, text: value.text, final: value.final, status: value.status as ReplyStatus, stopReason: value.stopReason, dropped: count(value.dropped), count: count(value.count) }
  if (encodedBytes(item) > ITEM_BYTES) return invalid()
  return item
}

export function parseFrom(raw: unknown): FromLabel {
  const value = record(raw, ["name", "host"])
  if (value.name !== null && !isName(value.name)) return invalid()
  if (typeof value.host !== "string") return invalid()
  const bytes = Buffer.byteLength(value.host)
  if (bytes < 1 || bytes > 256) return invalid()
  return { name: value.name, host: value.host }
}

const fromSender = (item: MessageItem): boolean => item.key.kind === "request" || item.key.kind === "close" || item.key.kind === "expired"
export const itemSource = (item: MessageItem): string => fromSender(item) ? item.key.senderHostId : item.receiver.hostId
export const itemDestination = (item: MessageItem): Party => fromSender(item) ? item.receiver : { hostId: item.key.senderHostId, agentId: item.key.senderAgentId }

export function fitItem<T extends Omit<MessageItem, "seq" | "createdAt">>(item: T): T {
  const fits = (text: string): boolean => encodedBytes({ ...item, text }) + ALLOWANCE <= ITEM_BYTES
  if (fits(item.text)) return item
  const prefix = (length: number): string => {
    const cut = item.text.slice(0, length)
    return cut.length > 0 && /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
  }
  let low = 0, high = item.text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(prefix(middle) + CUT_NOTE)) low = middle
    else high = middle - 1
  }
  return { ...item, text: prefix(low) + CUT_NOTE }
}

export function messageSubmissionId(key: ItemKey): string {
  const hex = createHash("sha256").update("message:" + keyString(key)).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${(8 + (parseInt(hex[16]!, 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function newNonce(text: string): string {
  for (;;) {
    const nonce = crypto.randomBytes(4).toString("hex")
    if (!text.includes(nonce)) return nonce
  }
}

export function cutReply(text: string): string {
  if (!text) return "(no text)"
  return text.length > REPLY_CHARS ? text.slice(0, REPLY_CHARS) + CUT_NOTE : text
}

const wrap = (item: MessageItem): string => `<<<agency-message ${item.nonce}>>>\n${item.text}\n<<<end agency-message ${item.nonce}>>>`
const who = (item: MessageItem, from: FromLabel): string => from.name ?? shortId(fromSender(item) ? item.key.senderAgentId : item.receiver.agentId)

export function requestPrompt(item: MessageItem, from: FromLabel): string {
  const id = shortId(item.key.messageId)
  return `[Agency message ${id} from ${who(item, from)} · ${from.host} · request]\n${wrap(item)}\nReply with \`agy reply ${id}\` (add --final to close), or your final message in this turn is sent back as the reply.`
}

export function replyPrompt(item: MessageItem, from: FromLabel): string {
  const word = item.status === "reply" ? `reply ${item.key.n}` : item.status
  let head = item.final ? `final ${word}` : word
  if (item.final && item.stopReason !== null && item.stopReason !== "end_turn") head += ` · ${item.stopReason}`
  const dropped = item.dropped > 0 ? ` · ${item.dropped} earlier replies were dropped` : ""
  return `[Agency message ${shortId(item.key.messageId)} · ${head} · from ${who(item, from)} · ${from.host}${dropped}]\n${wrap(item)}`
}

export function approvalPrompt(item: MessageItem, from: FromLabel): string {
  return `[Agency message ${shortId(item.key.messageId)} · needs approval · from ${who(item, from)} · ${from.host}]\nThe receiver of this message is waiting for ${item.count} permission ${item.count === 1 ? "approval" : "approvals"} on ${from.host}, so its turn cannot finish. The prompts also appear in your chat when the user opens this session; otherwise they are answered in the receiver's editor or with :AgencyPermissions. Tell the user; do not try to answer them yourself.`
}

export function expiredPrompt(item: MessageItem, from: FromLabel): string {
  return `[Agency message ${shortId(item.key.messageId)} · expired · from ${who(item, from)} · ${from.host}]\nThe sender's message expired after 7 days without activity; replies to it are no longer delivered.`
}