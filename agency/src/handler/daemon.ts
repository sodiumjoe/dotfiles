import { createRuntimeEntry, type RuntimeEntryDriver } from "../entry/runtime.js"
import { createRuntimeEntryDriver } from "../entry/editor.js"
import { id, keys, object, text } from "../config/validate.js"
import { createHostInventory } from "../hosts/inventory.js"
import { createHostRouter, registerHostRouter, type HostRouter } from "../hosts/router.js"
import { createRemoteRosters } from "../hosts/remote-rosters.js"
import { createRemoteListing, runPayListing } from "../hosts/remote-listing.js"
import { createAttentionNotifier, type AttentionHost } from "../hosts/attention.js"
import { readDialogSetting } from "../hosts/dialog-setting.js"
import type { DialogContent, DialogHandle } from "../hosts/permission-dialog.js"
import { createDialogController, type DialogController } from "../hosts/permission-dialogs.js"
import { createRemoteRequests } from "../hosts/remote-requests.js"
import { connectBridge } from "../bridge/ssh.js"
import { bridgeError } from "../bridge/protocol.js"
import { createHandlerBridge, type HandlerBridge } from "../bridge/server.js"
import { join } from "node:path"
import { startAcpServer } from "../acp/server.js"
import { createLiveRouter } from "../acp/live-router.js"
import { productionLaunchContracts, type LaunchContract } from "../agent/contracts.js"
import { randomUUID } from "node:crypto"
import type { Duplex } from "node:stream"
import type { Server, Socket } from "node:net"
import { isDeepStrictEqual } from "node:util"
import { write } from "node:fs"
import { createHandlerTermination, formatTerminationFailure } from "./termination.js"
import { ControlError, PROTOCOL, errorReply, type HandlerStatus, type ControlRequest, type ControlReply } from "../control/protocol.js"
import { serveProtocols } from "../control/wire.js"
import { agencyLaunchMarker, exactAgencyBirth } from "../platform/launch-marker.js"
import { bindPrivateSocket } from "../platform/private-socket.js"
import { readHandlerRecord, writeHandlerRecord } from "../platform/private-state.js"
import { sameProcess, type HandlerGenerationRecord, type PlatformAdapter, type ProcessIdentity } from "../platform/types.js"
import { acpSocketPath, type PlatformPaths } from "../platform/paths.js"
import { shutdownHandler, type ShutdownContext } from "./shutdown.js"
import { checkOwnership } from "./ownership.js"
import { consumeCleanShutdown, markCleanShutdownSync, openEventLog, type EventLog } from "./event-log.js"
import { createAgentIndex } from "../agent/agent-index.js"
import { migrateIndex } from "../agent/index-migration.js"
import { defaultHomes } from "../agent/excerpt.js"
import { destinationEnvironment } from "../agent/environment.js"
import { createLiveCore, type LiveCore, type LiveCoreDependencies } from "../live/core.js"
import type { RosterRow } from "../live/roster.js"
import { dispatchLive } from "../live/dispatch.js"
import { liveErrorReply, REQUEST_PROTOCOL, type LiveReply } from "../live/protocol.js"
import { RequestError } from "../live/errors.js"
import { readBackendConfig } from "../agent/backend-config.js"
import { createOutboxStore, type ParentLink } from "../delegation/outbox.js"
import type { PermissionRef } from "../agent/permission-types.js"
import type { JsonObject } from "../agent/session-config.js"
import { createBox, type Box } from "../delegation/box.js"
import { NAME_OPS, answerIndex, createLaptopNames, type LaptopNames } from "../names/index-read.js"
import { createNameStore } from "../names/store.js"
import { createFocusTimes } from "../live/focus-times.js"
import { createSessionProjects } from "../live/session-projects.js"
import { createNameHub, hostLabel } from "../names/hub.js"
import { createHostLabel, createNaming, type Naming } from "../names/naming.js"
import { createHostRole } from "../hosts/role.js"
import { DELEGATION_OPS, delegationReply } from "../delegation/requests.js"
import { DEFAULT_ROOTS } from "../delegation/checkout.js"
import { acceptUpward, createCoordinator, parentActivity, type Coordinator, type DelegateRequest } from "../delegation/coordinator.js"
import { createOfferStore } from "../delegation/offer-store.js"
import { createPool, runPay, sshStatus } from "../delegation/pool.js"
import { createDelegateEntry } from "../delegation/entry.js"
import { unwrapReply } from "../delegation/reply.js"
import { createMessaging, type Messaging } from "../messaging/service.js"
import { MESSAGE_OPS } from "../messaging/ops.js"
import { READY_TIMEOUT_MS, STORE_TIMEOUT_MS, UNAVAILABLE_MESSAGING, type FromLabel } from "../messaging/model.js"
import { markForgotten } from "../messaging/records.js"
import { createRemovals } from "../messaging/removals.js"
import { createMover, type Mover } from "../messaging/mover.js"
import { answerMessageUpward } from "../messaging/upward.js"
import { createMessageOffers, type MessageOffers } from "../messaging/pass-through.js"
import { hostname } from "node:os"

export type HandlerOptions = {
  paths: PlatformPaths
  adapter: PlatformAdapter
  recordPath: string
  generation: string
  status: Duplex
  gate: Duplex
  onPhase?: (phase: HandlerStatus["phase"]) => Promise<void>
  liveDependencies?: LiveCoreDependencies
  warmModels?: boolean
  launchContracts?: readonly LaunchContract[]
  entryDriver?: RuntimeEntryDriver
  distDigest?: string | null
  attentionNotify?: (title: string, message: string) => void
  permissionDialog?: (content: DialogContent) => DialogHandle
  delegationRoots?: string[]
  ownershipCheckMs?: number
}

export function receiveStart(gate: Duplex, status: Duplex, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let content = "", settled = false
    const done = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      gate.off("data", data)
      for (const stream of [gate, status]) { stream.off("end", lost); stream.off("close", lost); stream.off("error", lost) }
      if (error) reject(error); else resolve()
    }
    const lost = (): void => done(new Error("startup gate lost its launcher"))
    const data = (bytes: Buffer): void => {
      content += bytes.toString("utf8")
      if (!"start\n".startsWith(content)) done(new Error("invalid startup gate token"))
      else if (content === "start\n") done()
    }
    const timer = setTimeout(() => done(new Error("startup gate timed out")), timeoutMs)
    gate.on("data", data)
    for (const stream of [gate, status]) { stream.once("end", lost); stream.once("close", lost); stream.once("error", lost); stream.resume() }
    if (gate.destroyed || status.destroyed || gate.readableEnded || status.readableEnded) lost()
  })
}

async function sendStatus(stream: Duplex, value: unknown): Promise<void> {
  if (stream.destroyed || stream.writableEnded) throw new Error("startup channel unavailable")
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup write timed out")), 1000)
    stream.write(JSON.stringify(value) + "\n", error => { clearTimeout(timer); if (error) reject(error); else resolve() })
  })
}

async function selfIdentity(adapter: PlatformAdapter): Promise<ProcessIdentity> {
  const deadline = Date.now() + 5000
  while (true) {
    try {
      const identity = await adapter.readProcess(process.pid)
      if (identity !== null) return identity
    } catch (error) { if (!(error instanceof Error) || !error.name.endsWith("ObservationUnavailable")) throw error }
    if (Date.now() >= deadline) throw new Error("Handler identity unavailable")
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

export async function runHandler(options: HandlerOptions): Promise<void> {
  let server: Server | undefined, current: HandlerGenerationRecord | undefined, termination = false, closing = false
  const sockets = new Set<Socket>()
  let shutdown: ShutdownContext | undefined
  let core: LiveCore | undefined, closeFocus: (() => Promise<void>) | undefined, closeProjects: (() => Promise<void>) | undefined
  let box: Box | undefined
  let stopWatch: (() => void) | undefined
  let messaging: Messaging | undefined
  let stopMessaging: (() => void) | undefined
  let router: HostRouter | undefined
  let remotes: ReturnType<typeof createRemoteRosters> | undefined
  let attentionTimer: NodeJS.Timeout | undefined
  let coordinatorTimer: NodeJS.Timeout | undefined
  let ownershipTimer: NodeJS.Timeout | undefined, superseded = false
  let coordinator: Coordinator | undefined
  let controller: DialogController | undefined
  let delegateEntry: ReturnType<typeof createDelegateEntry> | undefined
  let naming: Naming | undefined
  let watchingTable = false
  let bridge: HandlerBridge | undefined
  let acpServer: Awaited<ReturnType<typeof startAcpServer>> | undefined
  const state: HandlerStatus = { hostId: options.paths.hostKey, handlerGeneration: options.generation, phase: "starting", reconciliation: { classified: 0, total: 0, uncertain: 0 }, launches: [], capabilities: ["status", "doctor", "shutdown"], distDigest: options.distDigest ?? null }
  let resolveClosed: () => void = () => undefined, rejectClosed: (error: Error) => void = () => undefined
  const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject })
  void closed.catch(() => undefined)
  let closeOperation: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closeOperation) return closeOperation
    closing = true
    const attempts = [
      () => closeFocus?.(),
      () => closeProjects?.(),
      () => remotes?.close(),
      () => { if (attentionTimer) clearInterval(attentionTimer) },
      () => controller?.close(),
      () => { if (ownershipTimer) clearInterval(ownershipTimer) },
      () => { if (coordinatorTimer) clearInterval(coordinatorTimer); watchingTable = false },
      () => router?.close(),
      () => bridge?.close(),
      () => acpServer?.close(),
      () => stopWatch?.(),
      () => stopMessaging?.(),
      () => core?.close(),
      () => { options.status.destroy() },
      () => { options.gate.destroy() },
      ...[...sockets].map(socket => () => { socket.destroy() }),
      ...[server].filter(listener => listener !== undefined).map(listener => () => new Promise<void>((resolve, reject) => listener.close(error => { if (error) reject(error); else resolve() }))),
    ]
    closeOperation = Promise.allSettled(attempts.map(attempt => Promise.resolve().then(attempt))).then(results => {
      const failures = results.filter(result => result.status === "rejected").map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, "Handler close failed")
    })
    void closeOperation.then(resolveClosed, rejectClosed)
    return closeOperation
  }
  let interruptedStartup = false
  const terminate = createHandlerTermination({
    async drain() {
      const failures: unknown[] = []
      try { await core?.freezeAndDrain(true); await box?.flushed(); await messaging?.flushed() } catch (error) { failures.push(error) }
      const verified = await Promise.allSettled([
        Promise.resolve().then(() => core?.verifyDischarged()),
      ])
      failures.push(...verified.filter(result => result.status === "rejected").map(result => result.reason))
      if (interruptedStartup) failures.push(new Error("Handler startup interrupted by signal"))
      if (failures.length) throw new AggregateError(failures, "Handler discharge failed")
    },
    close,
  })
  let recordStop: (() => void) | undefined, recordFailure: ((error: unknown) => void) | undefined
  const onSignal = (): void => {
    if (termination) return
    interruptedStartup = shutdown === undefined
    termination = true
    void terminate().then(error => {
      if (error) {
        try { write(2, formatTerminationFailure(error), () => undefined) } catch {}
      } else recordStop?.()
      process.exit(error ? 70 : 0)
    })
  }
  const checkStartup = (): void => { if (termination || closing) throw new Error("Handler startup interrupted") }
  const channelError = (): void => undefined
  options.status.on("error", channelError); options.gate.on("error", channelError)
  process.on("SIGTERM", onSignal); process.on("SIGINT", onSignal)
  try {
    checkStartup()
    if (options.recordPath !== join(options.paths.runtimeRoot, "handler.json")) throw new Error("Handler record path mismatch")
    const pending = await readHandlerRecord(options.recordPath)
    if (pending.phase !== "launch_pending" || !pending.launchAttempted || pending.process !== null || pending.generation !== options.generation || pending.hostId !== options.paths.hostKey || pending.socketPath !== options.paths.handlerSocketPath || process.argv0 !== agencyLaunchMarker("handler", pending.launchAttemptId)) throw new Error("Handler pending record mismatch")
    checkStartup()
    const self = await selfIdentity(options.adapter)
    checkStartup()
    if (self.pid !== self.processGroupId || self.pid !== self.sessionId || self.uid !== process.getuid!() || self.gid !== process.getgid!() || self.bootId !== pending.launchBootId || !exactAgencyBirth(self.birth, process.argv0)) throw new Error("Handler identity mismatch")
    const gate = receiveStart(options.gate, options.status)
    void gate.catch(() => undefined)
    await sendStatus(options.status, { type: "identity", identity: self })
    await gate
    checkStartup()
    options.gate.destroy()
    const published = await readHandlerRecord(options.recordPath)
    const expected = { ...pending, phase: "identity_published", process: self }
    const live = await selfIdentity(options.adapter)
    if (!isDeepStrictEqual(published, expected) || !sameProcess(self, live)) throw new Error("Handler publication mismatch")
    checkStartup()
    current = published
    const root = options.paths.persistentRoot
    await sendStatus(options.status, { type: "gate_released", generation: options.generation }).catch(() => undefined)
    const dispatch = async (request: ControlRequest): Promise<ControlReply> => {
      if (request.handlerGeneration !== options.generation) return errorReply({ ...request, handlerGeneration: options.generation }, new ControlError("STALE_HANDLER"))
      if (request.op === "shutdown") return shutdown === undefined ? errorReply(request, new ControlError("INCOMPLETE", "Handler has not completed startup")) : shutdownHandler(request, shutdown)
      return { protocol: PROTOCOL, requestId: request.requestId, handlerGeneration: options.generation, ok: true, result: structuredClone({ ...state, issues: [...(state.issues ?? [])] }) }
    }
    const ready = () => state.phase === "ready" && !closing && !termination
    const dispatchRequest = async (raw: unknown): Promise<LiveReply> => core && state.phase === "ready" && !closing && !termination ? dispatchLive(core, raw, delegateEntry, naming, messaging?.commands, () => servedNames?.remotes() ?? []) : liveErrorReply({ requestId: typeof (raw as { requestId?: unknown }).requestId === "string" ? (raw as { requestId: string }).requestId : randomUUID() }, new RequestError("UNAVAILABLE", "the Handler is not ready"))
    server = await bindPrivateSocket(options.paths.runtimeRoot, "handler.sock", socket => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      void serveProtocols(socket, dispatch, 5000, dispatchRequest).then(async () => { if (shutdown?.accepted !== undefined) await shutdown.closeAfterReply() }).catch(rejectClosed)
    })
    if (termination || closing) await new Promise<void>(resolve => server!.close(() => resolve()))
    checkStartup()
    server.on("error", rejectClosed)
    server.on("close", () => { if (!closing) rejectClosed(new Error("control listener closed unexpectedly")) })
    current = { ...published, writer: "handler", phase: "socket_bound" }
    await writeHandlerRecord(options.recordPath, current)
    checkStartup()
    await options.onPhase?.("ready")
    checkStartup()
    const events = await openEventLog({ root, hostId: options.paths.hostKey })
    if (!(await consumeCleanShutdown(root)) && events.lastSequence() > 0) events.append({ type: "handler_unclean_exit" })
    events.append({ type: "handler_started", generation: options.generation })
    let stopped = false
    recordStop = () => { if (stopped) return; stopped = true; events.appendSync({ type: "handler_stopped", generation: options.generation }); if (!superseded) markCleanShutdownSync(root) }
    recordFailure = error => events.appendSync({ type: "handler_failed", generation: options.generation, message: String(error).slice(0, 512) })
    const launchContext = { paths: options.paths, adapter: options.adapter, state, shutdownPending: () => termination || shutdown?.pending !== undefined || shutdown?.accepted !== undefined }
    const agentIndex = createAgentIndex(root), names = createNameStore(root)
    const migrate = () => migrateIndex({ root, index: agentIndex, homes: defaultHomes(), events }).catch(error => events.append({ type: "index_migration_failed", message: String(error).slice(0, 512) }))
    if (await agentIndex.migrated()) void migrate()
    else await migrate()
    checkStartup()
    const indexed = new Set((await agentIndex.list()).map(entry => entry.agentId))
    const focusFailed = (error: unknown): void => events.append({ type: "focus_times_write_failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 512) })
    const servedFocus = await createFocusTimes({ root, known: agentId => indexed.has(agentId), failed: focusFailed })
    closeFocus = () => { servedFocus.touch(core?.focusedAgents() ?? []); return servedFocus.close().catch(focusFailed) }
    const projectsFailed = (error: unknown): void => events.append({ type: "session_projects_write_failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 512) })
    const servedProjects = await createSessionProjects({ root, known: agentId => indexed.has(agentId), failed: projectsFailed })
    closeProjects = () => servedProjects.close().catch(projectsFailed)
    core = createLiveCore({ context: launchContext, contracts: options.launchContracts ?? productionLaunchContracts(), index: agentIndex, names, focusTimes: servedFocus, projects: servedProjects, homes: defaultHomes(), events, released: agentId => naming?.release(agentId) ?? Promise.resolve(), onForget: agentId => messaging ? messaging.forgotten(agentId) : markForgotten(root, agentId) }, { ...options.liveDependencies, ...(options.warmModels ? { warmModels: true } : {}) })
    await core.initialize()
    await core.loadHandoff()
    checkStartup()
    bridge = await createHandlerBridge({ root: options.paths.runtimeRoot, identity: { hostId: options.paths.hostKey, handlerGeneration: options.generation } })
    if (termination || closing) await bridge.close()
    checkStartup()
    const servedCore = core
    const outboxes = createOutboxStore(root), offers = createOfferStore()
    const servedBox = box = createBox({ core, outbox: outboxes, roots: options.delegationRoots ?? DEFAULT_ROOTS, environment: () => destinationEnvironment(process.env), defaultBackend: async () => (await readBackendConfig(root)).defaultBackendId, changed: () => servedCore.touch(), stopping: launchContext.shutdownPending, log: event => events.append(event) })
    const inventory = createHostInventory(root)
    const role = createHostRole({ root, enrolled: async () => (await inventory.list()).length })
    let mover: Mover | undefined
    const hubRole = async (): Promise<boolean> => await role.role() === "hub"
    const servedMessaging = messaging = createMessaging({ root, hostId: options.paths.hostKey, generation: options.generation, core, outboxes, offers, names, identify: context => context.source === "peer" && relay.identify(context.peer), hostLabel: () => naming ? naming.hostLabel() : Promise.resolve(hostname().split(".")[0]!),
      resolve: (target, scope) => naming ? naming.resolve(target, scope) : Promise.reject(new RequestError("UNAVAILABLE", UNAVAILABLE_MESSAGING)), environment: () => destinationEnvironment(process.env), stopping: launchContext.shutdownPending, log: event => events.append(event),
      role: () => role.role(),
      forward: item => mover ? mover.forward(item, options.paths.hostKey) : Promise.reject(new RequestError("UNAVAILABLE", UNAVAILABLE_MESSAGING)),
      ready: async () => { if (await hubRole()) await mover?.ready() },
      relay: { owners: () => relay.owners(), identified: () => relay.identified(), upward: (payload, signal, channel) => relay.upward(payload, signal, channel) } })
    bridge.register(["live-read", "live-wait"], async ({ channel, payload }) => {
      if (!ready()) bridgeError("HANDLER_UNAVAILABLE")
      const value = object(payload)
      if (channel === "live-read") {
        keys(value, ["op"])
        if (value.op !== "agents") bridgeError("UNSUPPORTED_CAPABILITY")
        return { handlerGeneration: options.generation, agents: servedCore.liveRows() }
      }
      keys(value, ["after", "waitMs"])
      const after = value.after === null ? null : typeof value.after === "string" && value.after.length <= 128 ? value.after : bridgeError("UNSUPPORTED_CAPABILITY")
      if (typeof value.waitMs !== "number" || !Number.isInteger(value.waitMs) || value.waitMs < 0 || value.waitMs > 8000) bridgeError("UNSUPPORTED_CAPABILITY")
      return { revision: await servedCore.changed(after, value.waitMs as number) }
    })
    bridge.register(["live-request"], async ({ payload, context }) => {
      if (!ready()) bridgeError("HANDLER_UNAVAILABLE")
      const value = object(payload)
      if (DELEGATION_OPS.includes(String(value.op))) return delegationReply(String(value.op), value, servedBox, servedCore, offers)
      if (NAME_OPS.includes(String(value.op))) return answerIndex(value, { handlerGeneration: options.generation, index: agentIndex, store: names, live: () => servedCore.liveAgents().map(agent => agent.agentId) })
      if (MESSAGE_OPS.includes(String(value.op))) return servedMessaging.answer(value, context)
      if (!["excerpt", "permissions", "decide"].includes(String(value.op))) bridgeError("UNSUPPORTED_CAPABILITY")
      return dispatchRequest({ ...value, protocol: REQUEST_PROTOCOL, requestId: randomUUID() })
    })
    const ownerCore = core
    const entry = createRuntimeEntry({ hostId: options.paths.hostKey, generation: options.generation, driver: options.entryDriver ?? createRuntimeEntryDriver({ runtimeRoot: options.paths.runtimeRoot }), validate: async target => {
      return ownerCore.isLive(target)
    } })
    bridge.register(["entry-open", "runtime-entry-inspect"], async ({ channel, payload }) => {
      const value = object(payload); keys(value, channel === "entry-open" ? ["commandId", "ref"] : ["commandId"])
      return channel === "entry-open" ? entry.open(id(value.commandId), value.ref as never) : entry.inspect(id(value.commandId))
    })
    const coreBridge = bridge
    router = createHostRouter({ hostId: options.paths.hostKey, inventory, local: (channel, payload, signal) => coreBridge.dispatch(channel, payload, signal ?? new AbortController().signal), connect: enrollment => connectBridge(enrollment, { action: "internal-runtime-bridge", requiredCapabilities: ["live-read", "live-wait"] }),
      upward: (payload, _signal, sourceHostId) => acceptUpward(payload, sourceHostId, coordinator),
      names: (payload, _signal, sourceHostId) => naming ? naming.answerUpward(payload, sourceHostId) : bridgeError("HANDLER_UNAVAILABLE"),
      messages: (payload, _signal, sourceHostId) => answerMessageUpward(payload, sourceHostId, { role: () => role.role(), forward: item => mover ? mover.forward(item, sourceHostId) : Promise.reject(new RequestError("UNAVAILABLE", UNAVAILABLE_MESSAGING)) }) })
    const relay = registerHostRouter({ bridge, router, strict: () => messaging?.hubKnown() ?? false, onOwners: count => {
      if (count === 0) offers.clear("withdrawn: lost connection to the laptop")
      else void role.markRelayOwner().catch(error => events.append({ type: "relay_marker_failed", message: String(error).slice(0, 512) }))
    } })
    const hosts = router
    const listing = createRemoteListing({
      run: () => runPayListing(),
      onFailure: message => events.append({ type: "remote_listing_failed", message: message.slice(0, 512) }),
    })
    let laptopNames: LaptopNames | undefined, messageOffers: MessageOffers | undefined
    const whileHub = (step: () => void): void => { void hubRole().then(hub => { if (hub) step() }).catch(error => events.append({ type: "message_role_failed", message: String(error).slice(0, 512) })) }
    const removals = createRemovals(root)
    await removals.load().catch(error => events.append({ type: "message_removals_failed", message: String(error).slice(0, 512) }))
    const applyRemovals = (): void => { void servedMessaging.removed(removals.list()).catch(error => events.append({ type: "message_removal_failed", message: String(error).slice(0, 512) })) }
    applyRemovals()
    remotes = createRemoteRosters({
      list: () => inventory.list(),
      wait: async (hostId, after, waitMs) => text(object(await hosts.request({ hostId, channel: "live-wait", payload: { after, waitMs } }, undefined, waitMs + 5000)).revision),
      read: async hostId => {
        const reply = object(await hosts.request({ hostId, channel: "live-read", payload: { op: "agents" } }))
        if (!Array.isArray(reply.agents)) bridgeError("INVALID_HOST_REPLY")
        return { handlerGeneration: text(reply.handlerGeneration), agents: reply.agents as RosterRow[] }
      },
      listing,
      forget: async hostId => {
        await removals.record(hostId)
        await servedMessaging.removed([hostId]).catch(error => events.append({ type: "message_removal_failed", hostId, message: String(error).slice(0, 512) }))
        await inventory.forget(hostId); hosts.forget(hostId); await laptopNames?.forgotten()
      },
      log: event => events.append(event),
      onChange: hostId => { coordinator?.changed(hostId); controller?.changed(hostId); laptopNames?.changed(hostId); whileHub(() => { mover?.changed(hostId); void messageOffers?.read(hostId) }) },
    })
    const remoteHosts = remotes
    const label = createHostLabel({ role: () => role.role(), store: names })
    const hub = createNameHub({ root, hostId: options.paths.hostKey, local: names, hosts: () => remoteHosts.hosts(), ownLabel: label })
    await hub.load()
    const servedNaming = naming = createNaming({ hostId: options.paths.hostKey, store: names, hub, role: () => role.role(), hostLabel: label, known: agentId => servedCore.known(agentId), owners: () => relay.owners(),
      upward: payload => relay.upward(payload, AbortSignal.timeout(8000), "names") })
    const servedNames = laptopNames = createLaptopNames({ hub, remotes: () => remoteHosts.hosts(), inventory, request: (hostId, payload) => hosts.request({ hostId, channel: "live-request", payload }, AbortSignal.timeout(10000)).then(unwrapReply), log: event => events.append(event) })
    const messageHost = (hostId: string): string => hostId === options.paths.hostKey ? "laptop" : hostLabel(remoteHosts.hosts().find(value => value.hostId === hostId) ?? { hostId, hostname: hostId.slice(0, 12), name: null }, options.paths.hostKey)
    const messageLabel = async (hostId: string, agentId: string): Promise<FromLabel> => ({ name: hostId === options.paths.hostKey ? (await names.list()).get(agentId) ?? null : hub.names(hostId).get(agentId) ?? null, host: messageHost(hostId) })
    const passing = messageOffers = createMessageOffers({ hostId: options.paths.hostKey, hosts: () => remoteHosts.hosts(), supports: hostId => mover?.supports(hostId) ?? false, label: messageHost, name: async (hostId, agentId) => (await messageLabel(hostId, agentId)).name,
      request: (hostId, payload) => hosts.request({ hostId, channel: "live-request", payload }, AbortSignal.timeout(10000)).then(unwrapReply),
      changed: (senders, force) => coordinator?.offersChanged(senders, force), log: event => events.append(event) })
    const pool = createPool({ run: runPay, ssh: sshStatus, enroll: value => inventory.enroll(value), refresh: () => listing.request(0) })
    const delegation = coordinator = createCoordinator({ hostId: options.paths.hostKey, generation: options.generation, hosts: () => remoteHosts.hosts(), childName: (boxId, childId, parentHostId) => laptopNames?.childName(boxId, childId, parentHostId) ?? null, activity: parent => parentActivity(parent, options.paths.hostKey, servedCore.liveRows(), remoteHosts.hosts()),
      parentRow: parent => (parent.hostId === options.paths.hostKey ? servedCore.liveRows() : remoteHosts.hosts().find(value => value.hostId === parent.hostId)?.agents ?? []).find(row => row.agentId === parent.agentId) ?? null,
      parentSettings: async parent => {
        const rows = parent.hostId === options.paths.hostKey ? servedCore.liveRows() : object(await hosts.request({ hostId: parent.hostId, channel: "live-read", payload: { op: "agents" } }, AbortSignal.timeout(10000))).agents as RosterRow[] | undefined
        const found = Array.isArray(rows) ? rows.find(row => row.agentId === parent.agentId) : undefined
        return found?.live ? { backendId: found.backendId, mode: found.live.mode } : null
      },
      request: (hostId, payload) => hosts.request({ hostId, channel: "live-request", payload }, AbortSignal.timeout(10000)).then(unwrapReply),
      messages: { senders: () => passing.senders(), items: sender => passing.items(sender), capable: hostId => hostId === options.paths.hostKey || (mover?.supports(hostId) ?? false), empty: hostId => mover?.empty(hostId) ?? null },
      pool, enrolled: async () => (await inventory.list()).map(value => value.hostname), log: event => events.append(event) })
    mover = createMover({ root, hostId: options.paths.hostKey, hosts: () => remoteHosts.hosts(), enrolled: async () => (await inventory.list()).map(value => value.hostId),
      request: (hostId, payload, signal) => hosts.request({ hostId, channel: "live-request", payload }, signal ?? AbortSignal.timeout(STORE_TIMEOUT_MS)).then(unwrapReply),
      messageLabel, hostLabel: messageHost, poolStatus: hostId => delegation.poolStatus(hostId), removals,
      settled: () => remoteHosts.settled(READY_TIMEOUT_MS).then(() => laptopNames?.settled()),
      supported: hostId => { delegation.offersChanged(passing.senders().filter(sender => sender.hostId === hostId), false); void passing.read(hostId) }, log: event => events.append(event) })
    const isLaptop = (): boolean => remoteHosts.hosts().length > 0
    delegateEntry = createDelegateEntry({ core: servedCore, outbox: outboxes, hostId: options.paths.hostKey, isLaptop, coordinator: delegation, upward: payload => relay.upward(payload), owners: () => relay.owners() })
    const decideChild = async (parent: ParentLink, ref: PermissionRef, optionId: string): Promise<JsonObject> => {
      const request: DelegateRequest = { op: "decide", parent, ref, optionId }
      if (isLaptop()) return delegation.handle(request)
      if (relay.owners() === 0) throw new RequestError("UNAVAILABLE", "not connected to the laptop")
      return unwrapReply(await relay.upward(request))
    }
    coordinatorTimer = setInterval(() => {
      try { delegation.tick() } catch {}
      try { servedNames.tick() } catch {}
      try { servedMessaging.tick() } catch {}
      applyRemovals()
      whileHub(() => { mover?.tick(); passing.tick() })
    }, 60000)
    coordinatorTimer.unref()
    const tableCore = core
    watchingTable = true
    void (async () => {
      let after: string | null = null
      while (watchingTable) {
        after = await tableCore.changed(after, 30000).catch(() => null)
        if (watchingTable) { try { delegation.changed(options.paths.hostKey) } catch {} controller?.changed(options.paths.hostKey); whileHub(() => { mover?.changed(options.paths.hostKey); void passing.read(options.paths.hostKey) }) }
      }
    })()
    const remoteRequests = createRemoteRequests({ hostId: options.paths.hostKey, hosts: () => remoteHosts.hosts(), request: (route, signal, timeoutMs) => hosts.request(route, signal, timeoutMs) })
    const attentionCore = core, notify = options.attentionNotify
    const attentionHosts = (): AttentionHost[] => [{ hostId: options.paths.hostKey, label: "this laptop", agents: attentionCore.liveRows() },
      ...remoteHosts.hosts().map(host => ({ hostId: host.hostId, label: host.name ?? host.hostname.split(".")[0]!, agents: host.agents }))]
    const dialogs = controller = options.permissionDialog ? createDialogController({
      rows: attentionHosts, localHostId: options.paths.hostKey,
      approvals: () => remoteRequests.approvals(), decide: (ref, optionId) => remoteRequests.decide(ref, optionId), drawnIn: ref => coordinator?.drawnIn(ref) ?? [],
      show: options.permissionDialog, notify: notify ?? (() => {}),
      enabled: () => readDialogSetting(options.paths.persistentRoot), log: event => events.append(event),
    }) : undefined
    const notifier = notify ? createAttentionNotifier({ notify }) : undefined
    if (dialogs || notifier) {
      const observe = (): void => { try { notifier?.observe(attentionHosts()) } catch {} }
      attentionTimer = setInterval(() => {
        if (!dialogs) return observe()
        dialogs.tick().then(on => { if (!on) observe() }, observe)
      }, 2000)
      attentionTimer.unref()
    }
    const liveCore = core
    acpServer = await startAcpServer({ socketPath: acpSocketPath(options.paths), handlerGeneration: options.generation, onError: rejectClosed,
      router: connection => createLiveRouter({ core: liveCore, remotes: () => servedNames.remotes(), requests: remoteRequests, hostId: options.paths.hostKey, offers, naming: servedNaming, events, decideChild, ...connection }) })
    if (termination || closing) await acpServer.close()
    checkStartup()
    current = { ...current, phase: "ready", reconciliation: { classified: 0, total: 0, quarantined: 0 } }
    await writeHandlerRecord(options.recordPath, current)
    if (!isDeepStrictEqual(await readHandlerRecord(options.recordPath), current)) throw new Error("Handler readiness record changed")
    checkStartup()
    shutdown = { record: current, state, closeAfterReply: close, agents: core, flush: async () => { servedFocus.touch(servedCore.focusedAgents()); await servedFocus.flush().catch(focusFailed); await servedProjects.flush().catch(projectsFailed); await servedBox.flushed(); await servedMessaging.flushed() } }
    state.phase = "ready"
    const readyRecord = current, owned = { root: options.paths.runtimeRoot, generation: options.generation, record: () => readyRecord, server, adapter: options.adapter }
    let checking = false
    ownershipTimer = setInterval(() => {
      if (checking || !ready() || launchContext.shutdownPending()) return
      checking = true
      void checkOwnership(owned).then(result => {
        checking = false
        if (result !== "superseded" || !ready() || launchContext.shutdownPending()) return
        try { events.appendSync({ type: "handler_superseded", generation: options.generation }) } catch {}
        superseded = true
        onSignal()
      })
    }, options.ownershipCheckMs ?? 60000)
    ownershipTimer.unref()
    void core?.resumeHandoff(destinationEnvironment(process.env)).catch(() => undefined)
    stopWatch = servedBox.watch()
    stopMessaging = servedMessaging.watch()
    void servedBox.sweep().catch(() => undefined)
    await sendStatus(options.status, { type: "ready", generation: options.generation }).catch(() => undefined)
    options.status.destroy()
    await closed
    await events.flush()
    recordStop()
  } catch (error) {
    recordFailure?.(error)
    await sendStatus(options.status, { type: "failed", reason: String(error).slice(0, 512) }).catch(() => undefined)
    throw error
  } finally {
    try { await close() } finally {
      process.off("SIGTERM", onSignal); process.off("SIGINT", onSignal)
      options.status.destroy(); options.gate.destroy()
    }
  }
}