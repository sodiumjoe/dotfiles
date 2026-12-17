import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { expect, test } from "vitest";
import { connect } from "./acp";

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const received: any[] = [];
  let buffer = "";
  stdin.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line) {
        const message = JSON.parse(line);
        received.push(message);
        child.onMessage?.(message);
      }
    }
  });
  const child: any = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    killed: false,
    onMessage: undefined as undefined | ((message: any) => void),
    kill() {
      child.killed = true;
      emitter.emit("exit", null, "SIGTERM");
      emitter.emit("close", null, "SIGTERM");
      return true;
    },
    reply(message: object) {
      stdout.write(JSON.stringify(message) + "\n");
    },
  });
  return { child: child as ChildProcessWithoutNullStreams & { reply(m: object): void; onMessage?: (m: any) => void }, received };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("initialize is sent first and requests resolve by id", async () => {
  const { child, received } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", method: "noise", params: {} });
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: 99, method: "server/request", params: {} });
    child.reply({ jsonrpc: "2.0", id: message.id, result: { echo: message.method } });
  };
  const calls: any[] = [];
  const client = await connect((cmd, args, env) => {
    calls.push({ cmd, args, env });
    return child;
  });
  expect(received[0]).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  expect(calls[0].cmd.endsWith("/bin/agy")).toBe(true);
  expect(calls[0].args).toEqual(["acp"]);
  expect(calls[0].env.PATH).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  const [a, b] = await Promise.all([client.request("agency/roster", {}, 1000), client.request("agency/remotes", {}, 1000)]);
  expect(a).toEqual({ echo: "agency/roster" });
  expect(b).toEqual({ echo: "agency/remotes" });
  expect(received[1].id).not.toBe(received[2].id);
  client.close();
});

test("a request rejects on a JSON-RPC error", async () => {
  const { child } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
    else child.reply({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: "nope" } });
  };
  const client = await connect(() => child);
  await expect(client.request("x", {}, 1000)).rejects.toThrow("nope");
  client.close();
});

test("a request times out", async () => {
  const { child } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
  };
  const client = await connect(() => child);
  await expect(client.request("slow", {}, 20)).rejects.toThrow("timed out");
  client.close();
});

test("pending requests reject when the process exits and closed resolves", async () => {
  const { child } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
  };
  const client = await connect(() => child);
  const pending = client.request("slow", {}, 5000);
  await tick();
  child.emit("close", 70, null);
  await expect(pending).rejects.toThrow("exited with code 70");
  await expect(client.closed).resolves.toBe("exited with code 70");
  await expect(client.request("again", {}, 1000)).rejects.toThrow("exited with code 70");
});

test("a reply still in stdout when the process exits resolves", async () => {
  const { child } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
    else {
      child.emit("exit", 0, null);
      child.reply({ jsonrpc: "2.0", id: message.id, result: { last: true } });
      child.stdout.on("end", () => child.emit("close", 0, null));
      (child.stdout as PassThrough).end();
    }
  };
  const client = await connect(() => child);
  await expect(client.request("final", {}, 1000)).resolves.toEqual({ last: true });
  await expect(client.closed).resolves.toBe("exited with code 0");
});

test("connect rejects when the process exits before initialize", async () => {
  const { child } = fakeChild();
  const promise = connect(() => child);
  await tick();
  child.emit("close", 70, null);
  await expect(promise).rejects.toThrow("exited with code 70");
});

test("close kills the process", async () => {
  const { child } = fakeChild();
  child.onMessage = (message) => {
    if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
  };
  const client = await connect(() => child);
  client.close();
  expect(child.killed).toBe(true);
  await expect(client.closed).resolves.toMatch(/signal SIGTERM/);
});
