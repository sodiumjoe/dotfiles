import { environment } from "@raycast/api";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseChrome, type ChromeWindow, type Tab } from "./tabs";

const run = promisify(execFile);

type ExecError = Error & { killed?: boolean; stderr?: string };

async function chromeTabs(args: string[]): Promise<string> {
  try {
    const { stdout } = await run(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        join(environment.assetsPath, "chrome-tabs.js"),
        ...args,
      ],
      { timeout: 30_000 },
    );
    return stdout;
  } catch (error) {
    const e = error as ExecError;
    const stderr = (e.stderr ?? "").trim();
    if (stderr.includes("-1743") || stderr.includes("Not authorized")) {
      throw new Error(
        "Raycast needs permission to control Google Chrome. Allow it in System Settings → Privacy & Security → Automation.",
      );
    }
    if (e.killed) throw new Error("Google Chrome didn't respond in time.");
    throw new Error(stderr || e.message);
  }
}

function status<T extends string>(stdout: string, allowed: readonly T[]): T {
  const value = (JSON.parse(stdout) as { status?: unknown }).status;
  if (!allowed.includes(value as T)) throw new Error(`Unexpected reply from Google Chrome: ${stdout.trim()}`);
  return value as T;
}

export async function listChrome(): Promise<{ tabs: Tab[]; windows: ChromeWindow[] }> {
  return parseChrome(await chromeTabs(["list"]));
}

export async function focusWindow(window: ChromeWindow): Promise<"focused" | "missing"> {
  return status(await chromeTabs(["focus-window", window.windowId, window.name]), ["focused", "missing"] as const);
}

export async function focusTab(tab: Tab): Promise<"focused" | "missing"> {
  return status(await chromeTabs(["focus", tab.windowId, tab.tabId, tab.url]), ["focused", "missing"] as const);
}

export async function closeTab(tab: Tab): Promise<"closed" | "missing"> {
  return status(await chromeTabs(["close", tab.windowId, tab.tabId, tab.url]), ["closed", "missing"] as const);
}