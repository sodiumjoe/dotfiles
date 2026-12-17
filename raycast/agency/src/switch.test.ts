import { expect, test } from "vitest";
import { execAgy, parseSwitch, runSwitch } from "./switch";

const ok = (outcome: string) =>
  JSON.stringify({
    protocol: "agency-request/1",
    ok: true,
    result: { state: "switch", agentId: "a1", outcome },
  });

test("a switched result is ok and shown", () => {
  expect(parseSwitch(ok("switched") + "\n", "")).toEqual({
    ok: true,
    notShown: false,
  });
});

test("switched_not_shown is ok and not shown", () => {
  expect(parseSwitch(ok("switched_not_shown") + "\n", "")).toEqual({
    ok: true,
    notShown: true,
  });
});

test("an error envelope gives its message as-is", () => {
  const stdout = JSON.stringify({
    protocol: "agency-request/1",
    ok: false,
    error: { code: "not_found", message: "Session not found" },
  });
  expect(parseSwitch(stdout, "noise\n")).toEqual({
    ok: false,
    message: "Session not found",
  });
});

test("output that isn't an agency-request/1 envelope asks to update Agency", () => {
  const usage = JSON.stringify({
    protocol: "agency-control/2",
    ok: false,
    error: { code: "usage", message: "unknown command switch" },
  });
  expect(parseSwitch(usage, "")).toEqual({
    ok: false,
    message: "Update Agency (agy switch failed)",
  });
  expect(parseSwitch("", "agy: unknown command\nmore\n")).toEqual({
    ok: false,
    message: "Update Agency (agy switch failed)\nagy: unknown command",
  });
  expect(parseSwitch("not json", "\n")).toEqual({
    ok: false,
    message: "Update Agency (agy switch failed)",
  });
});

test("runSwitch runs agy switch with the fixed PATH and parses output from a failed exit", async () => {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const result = await runSwitch("a1", async (file, args, env) => {
    calls.push({ file, args, env });
    return {
      stdout: JSON.stringify({
        protocol: "agency-request/1",
        ok: false,
        error: { code: "x", message: "No tmux client attached" },
      }),
      stderr: "",
    };
  });
  expect(result).toEqual({ ok: false, message: "No tmux client attached" });
  expect(calls[0].file.endsWith("/bin/agy")).toBe(true);
  expect(calls[0].args).toEqual(["switch", "a1", "--json"]);
  expect(calls[0].env.PATH).toBe(
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  );
  expect(calls[0].env.HOME).toBe(process.env.HOME);
});

test("a switch killed for the timeout says it timed out", async () => {
  const result = await runSwitch("a1", (_file, _args, env) =>
    execAgy("/bin/sleep", ["5"], env, 50),
  );
  expect(result).toEqual({
    ok: false,
    message: "Could not switch: agy switch timed out",
  });
});