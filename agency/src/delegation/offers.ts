import { absolutePath, id, keys, object, text } from "../config/validate.js"
import { parsePermissionRef, type PermissionOffer, type PermissionRef } from "../agent/permission-types.js"
import type { JsonObject } from "../agent/session-config.js"
import { RequestError } from "../live/errors.js"
import { isName } from "../names/store.js"

export type ChildOffer = { ref: PermissionRef; title: string; summary: string; options: JsonObject[]; originCwd: string; toolCallId: string; kind: string | null }
export type ParentOffer = ChildOffer & { childId: string; box: string; childName?: string; messageId?: string }
export type MoreEntry = { childId: string; box: string; count: number; messageId?: string }

export const SUMMARY_BYTES = 4096
export const SET_BYTES = 262144
const TITLE_BYTES = 1024
const OPTION_NAME_BYTES = 256
const MAX_OPTIONS = 128

function cut(raw: string, limit: number): string {
  const value = raw.toWellFormed(), bytes = Buffer.from(value)
  if (bytes.length <= limit) return value
  let end = limit
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString("utf8")
}

function lines(subject: JsonObject): string[] {
  const result: string[] = []
  const raw = subject.rawInput
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && typeof (raw as JsonObject).command === "string") result.push((raw as JsonObject).command as string)
  if (Array.isArray(subject.locations)) for (const location of subject.locations) if (typeof location === "object" && location !== null && typeof (location as JsonObject).path === "string") result.push((location as JsonObject).path as string)
  if (Array.isArray(subject.content)) for (const item of subject.content) {
    if (typeof item !== "object" || item === null) continue
    const entry = item as JsonObject
    if (entry.type === "content" && typeof entry.content === "object" && entry.content !== null && typeof (entry.content as JsonObject).text === "string") result.push((entry.content as JsonObject).text as string)
    else if (entry.type === "diff" && typeof entry.newText === "string") result.push(entry.newText)
  }
  return result
}

function valid(value: unknown): string | null {
  try { return text(value) } catch { return null }
}
function reducedOptions(options: JsonObject[]): JsonObject[] {
  const result: JsonObject[] = []
  for (const option of options) {
    if (result.length >= MAX_OPTIONS) break
    const optionId = valid(option.optionId), kind = valid(option.kind)
    if (optionId === null || kind === null) continue
    result.push({ optionId, name: cut(typeof option.name === "string" ? option.name : "", OPTION_NAME_BYTES), kind })
  }
  return result
}
function reducedCwd(value: string): string {
  try { return absolutePath(value) } catch { return "/" }
}
function reducedCallId(value: string): string {
  return valid(value) ?? (cut(value.replace(/[\x00-\x1f\x7f-\x9f]/gu, ""), 256) || "unknown")
}

export function reduceOffer(offer: PermissionOffer): ChildOffer {
  const subject = offer.subject
  return {
    ref: offer.ref,
    title: cut(offer.title, TITLE_BYTES),
    summary: cut(lines(subject).join("\n"), SUMMARY_BYTES),
    options: reducedOptions(offer.options),
    originCwd: reducedCwd(offer.originCwd),
    toolCallId: reducedCallId(offer.toolCallId),
    kind: valid(subject.kind),
  }
}

export function boundSet(offers: ParentOffer[]): { offers: ParentOffer[]; more: MoreEntry[] } {
  const kept: ParentOffer[] = [], counts = new Map<string, MoreEntry>()
  let size = 2, full = false
  for (const offer of offers) {
    const next = size + Buffer.byteLength(JSON.stringify(offer)) + (kept.length ? 1 : 0)
    if (!full && next <= SET_BYTES) { kept.push(offer); size = next; continue }
    full = true
    const key = offer.box + "\u0000" + offer.childId + "\u0000" + (offer.messageId ?? ""), entry = counts.get(key)
    if (entry) entry.count++
    else counts.set(key, { childId: offer.childId, box: offer.box, count: 1, ...(offer.messageId === undefined ? {} : { messageId: offer.messageId }) })
  }
  return { offers: kept, more: [...counts.values()] }
}

function invalid(): never { throw new RequestError("INVALID", "invalid child offer") }
function bounded(value: unknown, limit: number): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > limit || !value.isWellFormed()) invalid()
  return value
}

export function parseParentOffer(raw: unknown): ParentOffer {
  try {
    const v = object(raw)
    const named = Object.hasOwn(v, "childName"), message = Object.hasOwn(v, "messageId")
    keys(v, ["ref", "title", "summary", "options", "originCwd", "toolCallId", "kind", "childId", "box", ...(named ? ["childName"] : []), ...(message ? ["messageId"] : [])])
    if (named && !isName(v.childName)) invalid()
    if (!Array.isArray(v.options) || v.options.length > MAX_OPTIONS) invalid()
    const options = v.options.map(item => {
      const option = object(item)
      text(option.optionId)
      bounded(option.name, OPTION_NAME_BYTES)
      return structuredClone(option) as JsonObject
    })
    if (v.kind !== null) text(v.kind)
    return { ref: parsePermissionRef(v.ref), title: bounded(v.title, TITLE_BYTES), summary: bounded(v.summary, SUMMARY_BYTES), options, originCwd: absolutePath(v.originCwd), toolCallId: text(v.toolCallId), kind: v.kind as string | null, childId: id(v.childId), box: text(v.box), ...(named ? { childName: v.childName as string } : {}), ...(message ? { messageId: id(v.messageId) } : {}) }
  } catch (error) {
    if (error instanceof RequestError) throw error
    return invalid()
  }
}

export type OfferSet = { parentAgentId: string; generation: string; seq: number; offers: ParentOffer[]; more: MoreEntry[] }

export function parseOfferSet(raw: unknown): OfferSet {
  try {
    const v = object(raw)
    keys(v, ["parentAgentId", "generation", "seq", "offers", "more"])
    if (typeof v.seq !== "number" || !Number.isSafeInteger(v.seq) || v.seq < 0 || !Array.isArray(v.offers) || !Array.isArray(v.more) || Buffer.byteLength(JSON.stringify(v.offers)) > SET_BYTES) invalid()
    const more = v.more.map(item => {
      const entry = object(item)
      const message = Object.hasOwn(entry, "messageId")
      keys(entry, ["childId", "box", "count", ...(message ? ["messageId"] : [])])
      if (typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 1) invalid()
      return { childId: id(entry.childId), box: text(entry.box), count: entry.count, ...(message ? { messageId: id(entry.messageId) } : {}) }
    })
    return { parentAgentId: id(v.parentAgentId), generation: id(v.generation), seq: v.seq, offers: v.offers.map(parseParentOffer), more }
  } catch (error) {
    if (error instanceof RequestError) throw error
    return invalid()
  }
}