import { randomUUID } from "node:crypto"
import type { AgentAddress } from "../src/names/hub.js"
import { SENDER_CLOSED, newNonce, type ItemKind, type MessageItem, type Party } from "../src/messaging/model.js"
import type { ReceivedRecord, SentRecord } from "../src/messaging/records.js"

export const own = "f".repeat(64), beta = "b".repeat(64), gamma = "c".repeat(64)
export const hosts = { own, beta, gamma }
export const CREATED_AT = "2026-12-11T00:00:00.000Z"

export type ItemInput = Partial<Omit<MessageItem, "key" | "receiver">> & { sender?: Partial<Party>; receiver?: Partial<Party>; messageId?: string; n?: number }

export function messageItem(kind: ItemKind, input: ItemInput = {}, senderHostId = beta, receiverHostId = own): MessageItem {
  const { sender, receiver, messageId, n, ...rest } = input
  const text = rest.text ?? (kind === "close" ? SENDER_CLOSED : "hello")
  return {
    key: { senderHostId: sender?.hostId ?? senderHostId, senderAgentId: sender?.agentId ?? randomUUID(), messageId: messageId ?? randomUUID(), kind, n: n ?? (kind === "reply" || kind === "approval" ? 1 : 0) },
    receiver: { hostId: receiver?.hostId ?? receiverHostId, agentId: receiver?.agentId ?? randomUUID() },
    seq: 1, createdAt: CREATED_AT, hop: 0, nonce: newNonce(text), final: false, status: "reply", stopReason: null, dropped: 0, count: 0, ...rest, text,
  }
}

export const requestItem = (input: ItemInput = {}): MessageItem => messageItem("request", input)
export const replyItem = (input: ItemInput = {}): MessageItem => messageItem("reply", input, own, beta)
export const closeItem = (input: ItemInput = {}): MessageItem => messageItem("close", input)

export function sentRecord(input: Partial<SentRecord> & { to?: AgentAddress } = {}): SentRecord {
  return { version: 1, messageId: randomUUID(), senderAgentId: randomUUID(), to: { agentId: randomUUID(), hostId: beta, host: "beta", name: null }, hop: 0, state: "sending", outcome: null, replies: 0, notices: 0, approvalAt: null, createdAt: CREATED_AT, activityAt: CREATED_AT, ...input }
}

export function receivedRecord(input: Partial<ReceivedRecord> = {}): ReceivedRecord {
  return { version: 1, messageId: randomUUID(), receiverAgentId: randomUUID(), sender: { hostId: beta, agentId: randomUUID() }, from: { name: null, host: "beta" }, hop: 0, state: "open", handling: null, repliedInTurn: false, replies: 0, attributed: [], notices: 0, createdAt: CREATED_AT, activityAt: CREATED_AT, closedReason: null, ...input }
}