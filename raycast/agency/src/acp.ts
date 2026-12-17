import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export type AcpClient = {
  request<T>(method: string, params: object, timeoutMs: number): Promise<T>;
  close(): void;
  closed: Promise<string>;
};

type Spawn = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export function connect(spawn: Spawn): Promise<AcpClient> {
  const child = spawn(join(homedir(), "bin", "agy"), ["acp"], { ...process.env, PATH });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let reason: string | null = null;
  let buffer = "";
  let markClosed: (reason: string) => void = () => {};
  const closed = new Promise<string>((resolve) => {
    markClosed = resolve;
  });

  const finish = (text: string) => {
    if (reason !== null) return;
    reason = text;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(text));
    }
    pending.clear();
    markClosed(text);
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method !== undefined || typeof message.id !== "number") continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message ?? "request failed"));
      else entry.resolve(message.result);
    }
  });
  child.stdout.on("error", () => {});
  child.stderr.on("data", () => {});
  child.stdin.on("error", () => {});
  child.on("error", (error) => finish(error.message));
  child.on("close", (code, signal) => finish(signal ? `exited with signal ${signal}` : `exited with code ${code}`));

  const request = <T>(method: string, params: object, timeoutMs: number): Promise<T> => {
    if (reason !== null) return Promise.reject(new Error(reason));
    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };

  const client: AcpClient = {
    request,
    close: () => {
      child.kill();
    },
    closed,
  };

  return request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 10000).then(
    () => client,
    (error) => {
      client.close();
      throw error;
    },
  );
}
