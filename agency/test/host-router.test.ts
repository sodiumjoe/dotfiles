import assert from "node:assert/strict"
import test from "node:test"
import { createHostRouter, registerHostRouter } from "../src/hosts/router.js"
import type { BridgeTransport } from "../src/bridge/ssh.js"
import type { HandlerBridge } from "../src/bridge/server.js"

const local = "a".repeat(64), remote = "b".repeat(64), unknown = "c".repeat(64)

function fakeTransport(behaviour: (channel: string, payload: unknown, options: { timeoutMs?: number }) => Promise<unknown>) {
  let close!: () => void
  const state = { closes: 0, closed: new Promise<void>(resolve => { close = resolve }), end: () => close() }
  const transport = { hello: { capabilities: [] }, diagnostics: "", peer: { onRequest() {} }, request: (channel: string, payload: unknown, options: { timeoutMs?: number } = {}) => behaviour(channel, payload, options), close() { state.closes++ }, closed: state.closed } as unknown as BridgeTransport
  return { transport, state }
}

function router(connect: () => Promise<BridgeTransport>, list = async () => [{ hostId: remote, hostname: "devbox" }]) {
  return createHostRouter({ hostId: local, inventory: { list }, local: async () => null, connect })
}

test("a failed request keeps the host connection", async () => {
  let connects = 0
  const { transport, state } = fakeTransport(async () => { throw new Error("UNSUPPORTED_CAPABILITY") })
  const hosts = router(async () => { connects++; return transport })
  await assert.rejects(hosts.request({ hostId: remote, channel: "live-read", payload: {} }), /UNSUPPORTED_CAPABILITY/)
  await assert.rejects(hosts.request({ hostId: remote, channel: "live-read", payload: {} }), /UNSUPPORTED_CAPABILITY/)
  assert.deepEqual([connects, state.closes], [1, 0])
  hosts.close()
})

test("a host whose transport closed is connected again", async () => {
  const transports = [fakeTransport(async () => "first"), fakeTransport(async () => "second")]
  let index = 0
  const hosts = router(async () => transports[index++]!.transport)
  assert.equal(await hosts.request({ hostId: remote, channel: "live-read", payload: {} }), "first")
  transports[0]!.state.end()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await hosts.request({ hostId: remote, channel: "live-read", payload: {} }), "second")
  hosts.close()
})

test("a request can set its own timeout", async () => {
  const seen: Array<number | undefined> = []
  const { transport } = fakeTransport(async (_channel, _payload, options) => { seen.push(options.timeoutMs); return null })
  const hosts = router(async () => transport)
  await hosts.request({ hostId: remote, channel: "live-read", payload: {} }, undefined, 13000)
  await hosts.request({ hostId: remote, channel: "live-read", payload: {} })
  assert.deepEqual(seen, [13000, 10000])
  hosts.close()
})

test("a closed router does not connect", async () => {
  let connects = 0, release!: () => void
  const listed = new Promise<void>(resolve => { release = resolve })
  const { transport } = fakeTransport(async () => null)
  const hosts = router(async () => { connects++; return transport }, async () => { await listed; return [{ hostId: remote, hostname: "devbox" }] })
  const pending = hosts.request({ hostId: remote, channel: "live-read", payload: {} })
  hosts.close()
  release()
  await assert.rejects(pending, /BRIDGE_CLOSED/)
  assert.equal(connects, 0)
})

test("the newest bridge owns the relay and the previous one takes over when it closes", async () => {
  let handle!: (input: { context: unknown; channel: string; payload: unknown; signal: AbortSignal }) => Promise<unknown>
  const bridge = { register: (_channels: readonly string[], endpoint: typeof handle) => { handle = endpoint; return () => {} } } as unknown as HandlerBridge
  const hosts = router(async () => { throw new Error("unused") }, async () => [])
  registerHostRouter({ bridge, router: hosts })
  const peer = (name: string) => {
    let close!: () => void
    const closed = new Promise<void>(resolve => { close = resolve })
    return { value: { ready: Promise.resolve({ capabilities: [] }), request: async () => name, closed }, close }
  }
  const first = peer("first"), second = peer("second"), signal = new AbortController().signal
  assert.deepEqual(await handle({ context: { source: "peer", peer: first.value }, channel: "relay-register", payload: {}, signal }), { registered: true })
  assert.deepEqual(await handle({ context: { source: "peer", peer: second.value }, channel: "relay-register", payload: {}, signal }), { registered: true })
  const route = { hostId: unknown, channel: "live-read", payload: {} }
  assert.equal(await hosts.request(route), "second")
  second.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await hosts.request(route), "first")
  first.close()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(hosts.request(route), /HOST_UNAVAILABLE/)
  hosts.close()
})

test("a forgotten host's connection is closed", async () => {
  const { transport, state } = fakeTransport(async () => "ok")
  const hosts = router(async () => transport)
  assert.equal(await hosts.request({ hostId: remote, channel: "live-read", payload: {} }), "ok")
  hosts.forget(remote)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.closes, 1)
  hosts.forget(unknown)
  hosts.close()
})

test("a host that leaves the inventory loses its cached connection", async () => {
  let enrolled = [{ hostId: remote, hostname: "devbox" }]
  const { transport, state } = fakeTransport(async () => "ok")
  const hosts = router(async () => transport, async () => enrolled)
  assert.equal(await hosts.request({ hostId: remote, channel: "live-read", payload: {} }), "ok")
  enrolled = []
  await assert.rejects(hosts.request({ hostId: remote, channel: "live-read", payload: {} }), /HOST_UNAVAILABLE/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.closes, 1)
  hosts.close()
})

test("a devbox can route only reads through the laptop, while the laptop itself can route anything", async () => {
  let reverse!: (channel: string, payload: unknown, requestId: string, signal: AbortSignal) => Promise<unknown>
  const { transport } = fakeTransport(async () => "ok")
  ;(transport.peer as unknown as { onRequest: (handler: typeof reverse) => void }).onRequest = handler => { reverse = handler }
  const hosts = router(async () => transport)
  await hosts.request({ hostId: remote, channel: "live-read", payload: {} })
  const signal = new AbortController().signal
  await assert.rejects(reverse("host-route", { hostId: local, channel: "live-request", payload: { op: "permissions" } }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  await assert.rejects(reverse("host-route", { hostId: local, channel: "entry-open", payload: {} }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  assert.equal(await reverse("host-route", { hostId: local, channel: "live-read", payload: {} }, "r", signal), null)
  assert.equal(await hosts.request({ hostId: local, channel: "live-request", payload: { op: "permissions" } }), null)
  let handle!: (input: { context: unknown; channel: string; payload: unknown; signal: AbortSignal }) => Promise<unknown>
  registerHostRouter({ bridge: { register: (_channels: readonly string[], endpoint: typeof handle) => { handle = endpoint; return () => {} } } as unknown as HandlerBridge, router: hosts })
  await assert.rejects(handle({ context: { source: "peer", peer: {} }, channel: "host-route", payload: { hostId: local, channel: "live-request", payload: {} }, signal }), /UNSUPPORTED_CAPABILITY/)
  hosts.close()
})

test("a devbox sends a delegate request upward to the bridge that connected it", async () => {
  let handle!: (input: { context: unknown; channel: string; payload: unknown; signal: AbortSignal }) => Promise<unknown>
  const bridge = { register: (_channels: readonly string[], endpoint: typeof handle) => { handle = endpoint; return () => {} } } as unknown as HandlerBridge
  const hosts = router(async () => { throw new Error("unused") }, async () => [])
  const relay = registerHostRouter({ bridge, router: hosts })
  const calls: Array<[string, string, unknown]> = []
  const peer = (name: string) => {
    let close!: () => void
    const closed = new Promise<void>(resolve => { close = resolve })
    return { value: { ready: Promise.resolve({ capabilities: [] }), request: async (channel: string, payload: unknown) => { calls.push([name, channel, payload]); return "answer" }, closed }, close }
  }
  const first = peer("first"), second = peer("second"), signal = new AbortController().signal
  await handle({ context: { source: "peer", peer: first.value }, channel: "relay-register", payload: {}, signal })
  await handle({ context: { source: "peer", peer: second.value }, channel: "relay-register", payload: {}, signal })
  assert.equal(relay.owners(), 2)
  assert.equal(await relay.upward({ op: "list" }), "answer")
  assert.deepEqual(calls, [["second", "delegate", { op: "list" }]])
  first.close()
  second.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(relay.owners(), 0)
  await assert.rejects(relay.upward({ op: "list" }), /HOST_UNAVAILABLE/)
  hosts.close()
})

test("a devbox sends a names request upward on the names channel", async () => {
  let handle!: (input: { context: unknown; channel: string; payload: unknown; signal: AbortSignal }) => Promise<unknown>
  const bridge = { register: (_channels: readonly string[], endpoint: typeof handle) => { handle = endpoint; return () => {} } } as unknown as HandlerBridge
  const hosts = router(async () => { throw new Error("unused") }, async () => [])
  const relay = registerHostRouter({ bridge, router: hosts })
  const calls: Array<[string, string, unknown]> = []
  const peer = (name: string) => ({ ready: Promise.resolve({ capabilities: [] }), request: async (channel: string, payload: unknown) => { calls.push([name, channel, payload]); return "answer" }, closed: new Promise<void>(() => {}) })
  const signal = new AbortController().signal
  await handle({ context: { source: "peer", peer: peer("first") }, channel: "relay-register", payload: {}, signal })
  await handle({ context: { source: "peer", peer: peer("second") }, channel: "relay-register", payload: {}, signal })
  assert.equal(await relay.upward({ op: "resolve", target: "x" }, undefined, "names"), "answer")
  assert.equal(await relay.upward({ op: "list" }), "answer")
  assert.deepEqual(calls, [["second", "names", { op: "resolve", target: "x" }], ["second", "delegate", { op: "list" }]])
  hosts.close()
})

test("the laptop answers a delegate request from a devbox and refuses one it cannot handle", async () => {
  const signal = new AbortController().signal
  const capture = async (upward?: (payload: unknown, signal: AbortSignal, sourceHostId: string) => Promise<unknown>) => {
    let reverse!: (channel: string, payload: unknown, requestId: string, signal: AbortSignal) => Promise<unknown>
    const { transport } = fakeTransport(async () => "ok")
    ;(transport.peer as unknown as { onRequest: (handler: typeof reverse) => void }).onRequest = handler => { reverse = handler }
    const hosts = createHostRouter({ hostId: local, inventory: { list: async () => [{ hostId: remote, hostname: "devbox" }] }, local: async () => null, connect: async () => transport, ...(upward ? { upward } : {}) })
    await hosts.request({ hostId: remote, channel: "live-read", payload: {} })
    return { reverse, hosts }
  }
  const handled = await capture(async (payload, _signal, sourceHostId) => ({ handled: payload, sourceHostId }))
  assert.deepEqual(await handled.reverse("delegate", { op: "list" }, "r", signal), { handled: { op: "list" }, sourceHostId: remote })
  handled.hosts.close()
  const refused = await capture()
  await assert.rejects(refused.reverse("delegate", { op: "list" }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  refused.hosts.close()
})

test("the laptop answers a names request from a devbox with that devbox's host ID, and an older router refuses it", async () => {
  const signal = new AbortController().signal
  const capture = async (names?: (payload: unknown, signal: AbortSignal, sourceHostId: string) => Promise<unknown>) => {
    let reverse!: (channel: string, payload: unknown, requestId: string, signal: AbortSignal) => Promise<unknown>
    const { transport } = fakeTransport(async () => "ok")
    ;(transport.peer as unknown as { onRequest: (handler: typeof reverse) => void }).onRequest = handler => { reverse = handler }
    const hosts = createHostRouter({ hostId: local, inventory: { list: async () => [{ hostId: remote, hostname: "devbox" }] }, local: async () => null, connect: async () => transport, ...(names ? { names } : {}) })
    await hosts.request({ hostId: remote, channel: "live-read", payload: {} })
    return { reverse, hosts }
  }
  const handled = await capture(async (payload, _signal, sourceHostId) => ({ handled: payload, sourceHostId }))
  assert.deepEqual(await handled.reverse("names", { op: "resolve", target: "x" }, "r", signal), { handled: { op: "resolve", target: "x" }, sourceHostId: remote })
  await assert.rejects(handled.reverse("delegate", { op: "list" }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  handled.hosts.close()
  const refused = await capture()
  await assert.rejects(refused.reverse("names", { op: "resolve", target: "x" }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  refused.hosts.close()
})

test("the laptop answers a message request from a devbox with that devbox's host ID, and an older router refuses it", async () => {
  const signal = new AbortController().signal
  const capture = async (messages?: (payload: unknown, signal: AbortSignal, sourceHostId: string) => Promise<unknown>) => {
    let reverse!: (channel: string, payload: unknown, requestId: string, signal: AbortSignal) => Promise<unknown>
    const { transport } = fakeTransport(async () => "ok")
    ;(transport.peer as unknown as { onRequest: (handler: typeof reverse) => void }).onRequest = handler => { reverse = handler }
    const hosts = createHostRouter({ hostId: local, inventory: { list: async () => [{ hostId: remote, hostname: "devbox" }] }, local: async () => null, connect: async () => transport, ...(messages ? { messages } : {}) })
    await hosts.request({ hostId: remote, channel: "live-read", payload: {} })
    return { reverse, hosts }
  }
  const handled = await capture(async (payload, _signal, sourceHostId) => ({ handled: payload, sourceHostId }))
  assert.deepEqual(await handled.reverse("message", { op: "send", item: {} }, "r", signal), { handled: { op: "send", item: {} }, sourceHostId: remote })
  await assert.rejects(handled.reverse("names", { op: "resolve", target: "x" }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  handled.hosts.close()
  const refused = await capture()
  await assert.rejects(refused.reverse("message", { op: "send", item: {} }, "r", signal), /UNSUPPORTED_CAPABILITY/)
  refused.hosts.close()
})

function relayPeers(strict?: () => boolean) {
  let handle!: (input: { context: unknown; channel: string; payload: unknown; signal: AbortSignal }) => Promise<unknown>
  const bridge = { register: (_channels: readonly string[], endpoint: typeof handle) => { handle = endpoint; return () => {} } } as unknown as HandlerBridge
  const hosts = router(async () => { throw new Error("unused") }, async () => [])
  const counts: number[] = []
  const relay = registerHostRouter({ bridge, router: hosts, onOwners: count => { counts.push(count) }, ...(strict ? { strict } : {}) })
  const signal = new AbortController().signal
  const peer = (name: string) => {
    let close!: () => void
    const closed = new Promise<void>(resolve => { close = resolve })
    return { value: { ready: Promise.resolve({ capabilities: [] }), request: async (channel: string) => channel === "host-route-read" ? name : name + ":" + channel, closed } as never, close }
  }
  const register = (value: unknown) => handle({ context: { source: "peer", peer: value }, channel: "relay-register", payload: {}, signal })
  const route = { hostId: unknown, channel: "live-read", payload: {} }
  const at = async () => [await hosts.request(route), await relay.upward({ op: "list" })]
  return { hosts, relay, peer, register, at, counts }
}

test("after a laptop hello, a later bridge takes over only once it identifies, and the newest remaining one takes over when the owner closes", async () => {
  const { hosts, relay, peer, register, at, counts } = relayPeers(() => true)
  const first = peer("first"), second = peer("second")
  assert.equal(relay.identified(), false)
  await register(first.value)
  assert.equal(relay.identify(first.value), true)
  assert.equal(relay.identified(), true)
  await register(second.value)
  assert.equal(relay.owners(), 2)
  assert.deepEqual(await at(), ["first", "first:delegate"])
  assert.equal(await relay.upward({ op: "resolve" }, undefined, "names"), "first:names")
  assert.equal(relay.identify(second.value), true)
  assert.deepEqual(await at(), ["second", "second:delegate"])
  assert.equal(relay.identify({} as never), false)
  assert.deepEqual(await at(), ["second", "second:delegate"])
  second.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await at(), ["first", "first:delegate"])
  assert.equal(relay.identified(), false)
  const third = peer("third")
  await register(third.value)
  assert.deepEqual(await at(), ["first", "first:delegate"])
  first.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await at(), ["third", "third:delegate"])
  third.close()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(hosts.request({ hostId: unknown, channel: "live-read", payload: {} }), /HOST_UNAVAILABLE/)
  assert.deepEqual(counts, [1, 2, 1, 2, 1, 0])
  hosts.close()
})

test("with strict false a reconnecting bridge takes over at once", async () => {
  const { hosts, relay, peer, register, at } = relayPeers(() => false)
  const first = peer("first"), second = peer("second")
  await register(first.value)
  assert.equal(relay.identify(first.value), true)
  await register(second.value)
  assert.deepEqual(await at(), ["second", "second:delegate"])
  assert.equal(relay.identified(), false)
  second.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await at(), ["first", "first:delegate"])
  hosts.close()
})

test("identify moves the relay owner only while strict is true", async () => {
  let strict = false
  const { hosts, relay, peer, register, at } = relayPeers(() => strict)
  const first = peer("first"), second = peer("second")
  await register(first.value)
  await register(second.value)
  assert.equal(relay.identify(first.value), false)
  assert.deepEqual(await at(), ["second", "second:delegate"])
  assert.equal(relay.identified(), false)
  assert.equal(relay.identify(second.value), true)
  assert.equal(relay.identified(), true)
  strict = true
  assert.equal(relay.identify(first.value), true)
  assert.deepEqual(await at(), ["first", "first:delegate"])
  assert.equal(relay.identified(), true)
  hosts.close()
})