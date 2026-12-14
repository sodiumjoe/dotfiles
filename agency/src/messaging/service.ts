import type { LaunchEnvironment } from "../agent/environment.js"
import type { JsonObject } from "../agent/session-config.js"
import type { BridgeContext } from "../bridge/server.js"
import type { OutboxStore } from "../delegation/outbox.js"
import type { LiveCore } from "../live/core.js"
import { RequestError } from "../live/errors.js"
import type { LiveReply } from "../live/protocol.js"
import type { AgentAddress } from "../names/hub.js"
import type { NameStore } from "../names/store.js"
import { createMessageCommands, type MessageCommands } from "./commands.js"
import { createDelivery } from "./delivery.js"
import { createExchange, type Exchange } from "./exchange.js"
import { createHandling } from "./handling.js"
import { createLifecycle } from "./lifecycle.js"
import { unreachable, type FromLabel } from "./model.js"
import { answerMessageOp } from "./ops.js"
import { createQueues, type Queues } from "./queues.js"
import { createRecords, markForgotten, type Records } from "./records.js"

export type Messaging = { records: Records; queues: Queues; exchange: Exchange; commands: MessageCommands; answer(payload: Record<string, unknown>, context: BridgeContext): Promise<LiveReply>; watch(): () => void; tick(): void; forgotten(agentId: string): Promise<void>; removed(hostIds: string[]): Promise<void>; flushed(): Promise<void> }
export type MessagingInput = {
  root: string
  hostId: string
  core: LiveCore
  outboxes: OutboxStore
  names: NameStore
  hostLabel(): Promise<string>
  resolve(target: string, scope: "local" | "any"): Promise<AgentAddress>
  environment(): LaunchEnvironment
  stopping(): boolean
  now?(): number
  log?(event: { type: string } & Record<string, unknown>): void
}

const WAIT_MS = 30000
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 512)

export function createMessaging(input: MessagingInput): Messaging {
  const { core, log } = input
  const now = input.now ?? Date.now
  const records = createRecords(input.root, now), queues = createQueues(input.root, now)
  const live = (agentId: string): boolean => core.liveAgents().some(agent => agent.agentId === agentId)
  const label = async (agentId: string): Promise<FromLabel> => ({ name: (await input.names.list()).get(agentId) ?? null, host: await input.hostLabel() })
  const exchange = createExchange({
    hostId: input.hostId, records, queues, now,
    restorable: async agentId => live(agentId) || await core.indexed(agentId),
    known: async agentId => await core.known(agentId) || (await records.sent.list()).some(record => record.senderAgentId === agentId),
    child: async agentId => await input.outboxes.read(agentId) !== null,
    label,
    hostLabel: () => input.hostLabel(),
    changed: () => core.touch(),
    ...(log ? { log } : {}),
  })
  const handling = createHandling({ core, records, exchange, now, ...(log ? { log } : {}) })
  const lifecycle = createLifecycle({ hostId: input.hostId, records, queues, exchange, now, ...(log ? { log } : {}) })
  const commands = createMessageCommands({
    hostId: input.hostId, core, records, queues, exchange, outboxes: input.outboxes, now,
    resolve: (target, scope) => input.resolve(target, scope),
    hopOf: agentId => handling.hopOf(agentId),
    attempt: async (item, to) => {
      if (to.hostId !== input.hostId) throw new RequestError("UNAVAILABLE", unreachable(to.host))
      return exchange.store(item, await label(item.key.senderAgentId))
    },
  })
  const delivery = createDelivery({
    core, records, queues, exchange, now, environment: () => input.environment(), stopping: () => input.stopping(),
    beforeSubmit: (agent, entry) => { handling.attach(agent); handling.expect(agent.agentId, entry.submissionId, entry) },
    held: agentId => handling.held(agentId),
    ...(log ? { log } : {}),
  })
  let ticking: Promise<void> = Promise.resolve()
  const step = async (restores: boolean): Promise<void> => {
    try { await exchange.moveLocal() } catch (error) { log?.({ type: "message_move_failed", message: errorText(error) }) }
    await delivery.run({ restores })
  }
  return {
    records, queues, exchange, commands,
    answer: (payload, context) => answerMessageOp(payload, {
      outgoing: async () => ({ state: "outgoing", items: await exchange.outgoing(), empty: await exchange.empty() }) as unknown as JsonObject,
      store: async (item, from) => ({ ...await exchange.store(item, from) }),
      moved: async outcomes => { await exchange.moved(outcomes); return { state: "marked" } },
      confirm: async (sourceHostId, keys) => { await exchange.confirm(sourceHostId, keys); return { state: "confirmed" } },
    }, context),
    watch() {
      let watching = true
      void (async () => {
        try { await lifecycle.start() } catch (error) { log?.({ type: "message_lifecycle_failed", message: errorText(error) }) }
        try { await handling.startup() } catch (error) { log?.({ type: "message_handling_failed", message: errorText(error) }) }
        await delivery.start()
        let after: string | null = null
        while (watching) {
          handling.scan()
          after = await core.changed(after, WAIT_MS).catch(() => null)
          if (watching) await step(false)
        }
      })()
      return () => { watching = false; handling.close() }
    },
    tick() {
      ticking = (async () => {
        try { await lifecycle.tick() } catch (error) { log?.({ type: "message_lifecycle_failed", message: errorText(error) }) }
        await step(true)
      })()
    },
    async forgotten(agentId) {
      await markForgotten(input.root, agentId)
      await lifecycle.forgotten(agentId)
      await records.clearForgotten([agentId])
      core.touch()
    },
    removed: hostIds => lifecycle.removed(hostIds),
    async flushed() {
      await ticking
      await handling.flushed()
      await delivery.idle()
      await exchange.flushed()
      await records.flushed()
      await queues.flushed()
    },
  }
}