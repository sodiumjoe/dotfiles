import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { parseIndexAnswer } from "../src/names/index-read.js"

test("parseIndexAnswer accepts a well-formed answer and rejects bad names, IDs and flags", () => {
  const generation = randomUUID(), agentId = randomUUID()
  const answer = { state: "index", handlerGeneration: generation, agents: [{ agentId, name: "scout", live: true }, { agentId: randomUUID(), name: null, live: false }] }
  assert.deepEqual(parseIndexAnswer(answer), { handlerGeneration: generation, agents: answer.agents })
  const bad = (change: (value: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(answer)) as Record<string, unknown>
    change(copy)
    assert.throws(() => parseIndexAnswer(copy as never), { message: "INVALID_HOST_REPLY" })
  }
  const first = (value: Record<string, unknown>) => (value.agents as Array<Record<string, unknown>>)[0]!
  bad(value => { first(value).name = "Bad" })
  bad(value => { first(value).agentId = "x" })
  bad(value => { first(value).live = "yes" })
  bad(value => { first(value).extra = 1 })
  bad(value => { first(value).name = "x"; (value.agents as Array<Record<string, unknown>>)[1]!.agentId = first(value).agentId })
  bad(value => { delete value.handlerGeneration })
  bad(value => { value.state = "agents" })
})