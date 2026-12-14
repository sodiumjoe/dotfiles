import type { LaunchEnvironment } from "../agent/environment.js"
import type { JsonObject } from "../agent/session-config.js"
import type { BridgeContext } from "../bridge/server.js"
import type { OfferStore } from "../delegation/offer-store.js"
import type { OutboxStore } from "../delegation/outbox.js"
import type { HostRole } from "../hosts/role.js"
import type { LiveCore } from "../live/core.js"
import { RequestError } from "../live/errors.js"
import type { LiveReply } from "../live/protocol.js"
import type { AgentAddress } from "../names/hub.js"
import { NOT_CONNECTED } from "../names/naming.js"
import type { NameStore } from "../names/store.js"
import { createAttribution } from "./attribution.js"
import { createMessageCommands, type MessageCommands } from "./commands.js"
import { createDelivery } from "./delivery.js"
import { createExchange, type Exchange, type StoreResult } from "./exchange.js"
import { createHandling } from "./handling.js"
import { createLifecycle } from "./lifecycle.js"
import { unreachable, type FromLabel, type MessageItem } from "./model.js"
import { answerMessageOp, messageOffersReply, type Hello } from "./ops.js"
import { createQueues, type Queues } from "./queues.js"
import { createRecords, markForgotten, type Records } from "./records.js"
import { sendUpward, type UpwardRelay } from "./upward.js"

export type Messaging = { records: Records; queues: Queues; exchange: Exchange; commands: MessageCommands; answer(payload: Record<string, unknown>, context: BridgeContext): Promise<LiveReply>; hubKnown(): boolean; watch(): () => void; tick(): void; forgotten(agentId: string): Promise<void>; removed(hostIds: string[]): Promise<void>; flushed(): Promise<void> }
export type MessagingInput = {
  root: string
  hostId: string
  generation: string
  core: LiveCore
  outboxes: OutboxStore
  offers: OfferStore
  names: NameStore
  hostLabel(): Promise<string>
  resolve(target: string, scope: "local" | "any"): Promise<AgentAddress>
  role(): Promise<HostRole>
  forward?(item: MessageItem): Promise<StoreResult | "pending">
  ready?(): Promise<void>
  relay?: UpwardRelay
  environment(): LaunchEnvironment
  stopping(): boolean
  identify?(context: BridgeContext): boolean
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
  const attribution = createAttribution({ core, records, exchange })
  const lifecycle = createLifecycle({ hostId: input.hostId, records, queues, exchange, now, ...(log ? { log } : {}) })
  const commands = createMessageCommands({
    hostId: input.hostId, core, records, queues, exchange, outboxes: input.outboxes, now,
    resolve: (target, scope) => input.resolve(target, scope),
    hopOf: agentId => handling.hopOf(agentId),
    waiting: messageId => attribution.pending(messageId).then(count => count > 0),
    ...(input.ready ? { ready: input.ready } : {}),
    attempt: async (item, to) => {
      if (to.hostId === input.hostId) return exchange.store(item, await label(item.key.senderAgentId))
      const role = await input.role()
      if (role === "hub" && input.forward) return input.forward(item)
      if (role === "devbox") {
        if (!input.relay) throw new RequestError("UNAVAILABLE", NOT_CONNECTED)
        return sendUpward(item, input.relay)
      }
      throw new RequestError("UNAVAILABLE", unreachable(to.host))
    },
  })
  let role: HostRole = "standalone"
  const refreshRole = async (): Promise<void> => {
    try { role = await input.role() } catch (error) { log?.({ type: "message_role_failed", message: errorText(error) }) }
  }
  const delivery = createDelivery({
    core, records, queues, exchange, now, offers: input.offers, environment: () => input.environment(), stopping: () => input.stopping(),
    passThrough: () => role === "hub" || role === "devbox" && (input.relay?.identified() ?? false),
    beforeSubmit: (agent, entry) => { handling.attach(agent); handling.expect(agent.agentId, entry.submissionId, entry) },
    held: agentId => handling.held(agentId),
    delivered: () => core.touch(),
    ...(log ? { log } : {}),
  })
  const removed = async (hostIds: string[]): Promise<void> => {
    if (hostIds.length === 0) return
    const state = await records.host()
    const added = [...new Set(hostIds)].filter(id => id !== input.hostId && !Object.hasOwn(state.removed, id))
    if (added.length === 0) return
    await lifecycle.removed(added)
    const at = new Date(now()).toISOString()
    await records.setHost(host => { for (const id of added) host.removed[id] ??= at })
  }
  let ticking: Promise<void> = Promise.resolve(), hubKnown = false
  void records.host().then(state => { if (state.hubHostId !== null) hubKnown = true }, error => log?.({ type: "message_host_state_failed", message: errorText(error) }))
  const hello = async (value: Hello, context: BridgeContext): Promise<JsonObject> => {
    if (value.hubHostId === input.hostId) throw new RequestError("INVALID", "invalid message request")
    const at = new Date(now()).toISOString()
    let previous: string | null = null
    await records.setHost(host => {
      if (host.hubHostId !== null && host.hubHostId !== value.hubHostId) previous = host.hubHostId
      host.hubHostId = value.hubHostId
      if (value.pool !== null) host.pool = value.pool
      host.at = at
    })
    hubKnown = true
    if (previous !== null) log?.({ type: "message_hub_changed", from: previous, to: value.hubHostId })
    const owner = context.source === "peer" && input.identify ? input.identify(context) : false
    try { await removed(value.removed) } catch (error) { log?.({ type: "message_removal_failed", message: errorText(error) }) }
    return { state: "hello", handlerGeneration: input.generation, empty: await exchange.empty(), owner }
  }
  const step = async (restores: boolean): Promise<void> => {
    try { await exchange.moveLocal() } catch (error) { log?.({ type: "message_move_failed", message: errorText(error) }) }
    await refreshRole()
    await delivery.run({ restores })
  }
  let scanning: Promise<void> = Promise.resolve()
  const scanOffers = (): Promise<void> => scanning = attribution.scan().catch(error => log?.({ type: "message_attribution_failed", message: errorText(error) }))
  return {
    records, queues, exchange, commands,
    answer: (payload, context) => answerMessageOp(payload, {
      hello,
      outgoing: async () => ({ state: "outgoing", items: await exchange.outgoing(), empty: await exchange.empty() }) as unknown as JsonObject,
      store: async (item, from) => ({ ...await exchange.store(item, from) }),
      moved: async outcomes => { await exchange.moved(outcomes); return { state: "marked" } },
      confirm: async (sourceHostId, keys) => { await exchange.confirm(sourceHostId, keys); return { state: "confirmed" } },
      offers: async () => messageOffersReply(await attribution.offers()),
    }, context),
    hubKnown: () => hubKnown,
    watch() {
      let watching = true
      void (async () => {
        try { await lifecycle.start() } catch (error) { log?.({ type: "message_lifecycle_failed", message: errorText(error) }) }
        try { await handling.startup() } catch (error) { log?.({ type: "message_handling_failed", message: errorText(error) }) }
        await refreshRole()
        await delivery.start()
        let after: string | null = null
        while (watching) {
          handling.scan()
          await scanOffers()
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
    removed,
    async flushed() {
      await ticking
      await handling.flushed()
      await scanning
      await delivery.idle()
      await exchange.flushed()
      await records.flushed()
      await queues.flushed()
    },
  }
}