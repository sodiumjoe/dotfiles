import type { JsonObject } from "../agent/session-config.js"

const priority = new Map([["allow_once", 1], ["allow_always", 2], ["reject_once", 3], ["reject_always", 4]])
const rank = (option: JsonObject) => typeof option.kind === "string" ? priority.get(option.kind) ?? 999 : 999

export const orderOptions = (options: JsonObject[]): JsonObject[] => options.toSorted((a, b) => rank(a) - rank(b))