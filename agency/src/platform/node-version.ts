import { readFileSync } from "node:fs"

export const PINNED_NODE_VERSION = readFileSync(new URL("../../../../.node-version", import.meta.url), "utf8").trim()