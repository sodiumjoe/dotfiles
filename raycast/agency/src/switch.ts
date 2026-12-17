import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export type SwitchResult =
  { ok: true; notShown: boolean } | { ok: false; message: string };

type Run = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; stderr: string }>;

const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const UPDATE = "Update Agency (agy switch failed)";

function execAgy(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env }, (_error, stdout, stderr) => {
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export function parseSwitch(stdout: string, stderr: string): SwitchResult {
  let envelope: any;
  try {
    envelope = JSON.parse(stdout.trim());
  } catch {
    envelope = null;
  }
  if (envelope?.protocol === "agency-request/1") {
    if (envelope.ok === true)
      return {
        ok: true,
        notShown: envelope.result?.outcome === "switched_not_shown",
      };
    if (typeof envelope.error?.message === "string")
      return { ok: false, message: envelope.error.message };
  }
  const line = stderr
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text !== "");
  return { ok: false, message: line ? `${UPDATE}\n${line}` : UPDATE };
}

export async function runSwitch(
  agentId: string,
  run: Run = execAgy,
): Promise<SwitchResult> {
  const { stdout, stderr } = await run(
    join(homedir(), "bin", "agy"),
    ["switch", agentId, "--json"],
    { ...process.env, PATH },
  );
  return parseSwitch(stdout, stderr);
}