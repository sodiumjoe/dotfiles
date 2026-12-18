import { expect, test } from "vitest";
import { hostColor, order, preselect, refreshed, sessions, type RemoteHost, type RosterRow, type Session } from "./rows";

const NOW = Date.parse("2026-12-16T12:00:00Z");

function row(agentId: string, live: Partial<NonNullable<RosterRow["live"]>> | null = {}, extra: Partial<RosterRow> = {}): RosterRow {
  return {
    agentId,
    cwd: "/work",
    createdAt: "2026-12-16T00:00:00Z",
    title: null,
    lastActivityAt: null,
    live: live === null ? null : { activity: "idle", model: "m", mode: "default", pendingApprovals: 0, editors: 0, views: [], lastFocusedAt: null, ...live },
    ...extra,
  };
}

const view = (window: string, extra: object = {}) => ({
  tmux: { socket: "/tmp/tmux-1/default", pane: "%1", session: "s", window },
  nvim: "/tmp/nvim",
  focused: false,
  jumpable: true,
  ...extra,
});

function session(agentId: string, extra: Partial<Session> = {}): Session {
  return {
    agentId,
    title: agentId,
    host: "laptop",
    hostId: null,
    focusedNow: false,
    state: "waiting",
    approvals: 0,
    mark: "none",
    lastFocusedAt: null,
    createdAt: "2026-12-16T00:00:00Z",
    lastActivityAt: null,
    where: null,
    model: null,
    mode: null,
    cwd: "/",
    project: null,
    ...extra,
  };
}

function host(extra: Partial<RemoteHost> = {}): RemoteHost {
  return { hostId: "h1", hostname: "dev-box.example.com", name: null, state: "online", agents: [], error: null, ...extra };
}

test("order is lastFocusedAt descending, never-focused after by createdAt descending", () => {
  const list = [
    session("never-old", { createdAt: "2026-12-10T00:00:00Z" }),
    session("older", { lastFocusedAt: "2026-12-16T10:00:00Z" }),
    session("never-new", { createdAt: "2026-12-15T00:00:00Z" }),
    session("newer", { lastFocusedAt: "2026-12-16T11:00:00Z" }),
  ];
  expect(order(list, NOW)).toEqual(["newer", "older", "never-new", "never-old"]);
});

test("refresh keeps order, appends new sessions and marks missing ones ended", () => {
  const a = session("a", { mark: "jumpable", where: "laptop window 1", approvals: 1, state: "approval" });
  const b = session("b");
  const prior = new Map([["a", a], ["b", b]]);
  const result = refreshed(["a", "b"], [session("c"), { ...b, title: "renamed" }], prior);
  expect(result.map((s) => s.agentId)).toEqual(["a", "b", "c"]);
  expect(result[0]).toMatchObject({ state: "ended", mark: "none", where: null, approvals: 0, focusedNow: false });
  expect(result[1].title).toBe("renamed");
});

test("preselect picks row 2 when row 1 was focused within 5000 ms or is focused now, else row 1", () => {
  const recent = session("a", { lastFocusedAt: new Date(NOW - 4000).toISOString() });
  const stale = session("a", { lastFocusedAt: new Date(NOW - 6000).toISOString() });
  const second = session("b");
  expect(preselect([recent, second], NOW)).toBe("b");
  expect(preselect([session("a", { focusedNow: true }), second], NOW)).toBe("b");
  expect(preselect([stale, second], NOW)).toBe("a");
  expect(preselect([session("a")], NOW)).toBe("a");
  expect(preselect([recent], NOW)).toBe("a");
  expect(preselect([], NOW)).toBeUndefined();
});

test("a devbox session with a focused view sorts as now even with an old lastFocusedAt", () => {
  const remote = host({
    agents: [row("remote", { lastFocusedAt: "2026-12-16T09:00:00Z", views: [view("4", { focused: true })] })],
  });
  const local = row("local", { lastFocusedAt: "2026-12-16T11:59:00Z" });
  const built = sessions([local], [remote]).sessions;
  expect(order(built, NOW)).toEqual(["remote", "local"]);
  expect(built[1]).toMatchObject({ host: "dev-box", hostId: "h1", focusedNow: true, where: "dev-box, devbox window 4" });
});

test("marks: jumpable, open (views or editors without a jumpable view), none", () => {
  const built = sessions(
    [
      row("j", { views: [view("2")] }),
      row("v", { views: [view("2", { jumpable: false })] }),
      row("e", { editors: 1 }),
      row("n"),
    ],
    [],
  ).sessions;
  expect(built.map((s) => s.mark)).toEqual(["jumpable", "open", "open", "none"]);
  expect(built[0].where).toBe("laptop window 2");
  expect(built[1].where).toBeNull();
});

test("a jumpable view without a window gives no where", () => {
  const built = sessions([row("w", { views: [{ ...view("2"), tmux: { socket: "/s", pane: "%1", session: null, window: null } }] })], []).sessions;
  expect(built[0].where).toBeNull();
});

test("where prefers a focused jumpable view and state follows approvals then activity", () => {
  const built = sessions(
    [
      row("a", { views: [view("1"), view("2", { focused: true })], pendingApprovals: 2, activity: "working" }),
      row("b", { activity: "starting" }),
      row("c", { activity: "stopping" }),
      row("d", { activity: "idle" }),
    ],
    [],
  ).sessions;
  expect(built[0]).toMatchObject({ where: "laptop window 2", state: "approval", approvals: 2 });
  expect(built.map((s) => s.state)).toEqual(["approval", "working", "working", "waiting"]);
});

test("titles fall back from name to title to Untitled, and stopped rows are dropped", () => {
  const built = sessions([row("a", {}, { name: "Named", title: "T" }), row("b", {}, { title: "T" }), row("c"), row("d", null)], []).sessions;
  expect(built.map((s) => s.title)).toEqual(["Named", "T", "Untitled"]);
});

test("a host that isn't online becomes an unavailable entry", () => {
  const result = sessions(
    [],
    [
      host({ state: "offline", error: "ssh failed", agents: [row("x")] }),
      host({ hostId: "h2", name: "Build", state: "outdated" }),
      host({ hostId: "h3", state: "connecting" }),
    ],
  );
  expect(result.sessions).toEqual([]);
  expect(result.unavailable).toEqual([
    { host: "dev-box", reason: "ssh failed" },
    { host: "Build", reason: "outdated" },
    { host: "dev-box", reason: "connecting" },
  ]);
});

test("an older devbox row without lastFocusedAt or jumpable still builds", () => {
  const old: any = row("old", { views: [{ tmux: { socket: "/s/default", pane: "%1", session: "s", window: "3" }, nvim: "/n", focused: false }] });
  delete old.live.lastFocusedAt;
  const built = sessions([], [host({ agents: [old] })]).sessions;
  expect(built[0]).toMatchObject({ lastFocusedAt: null, mark: "open", where: null });
  expect(order([built[0], session("focused", { lastFocusedAt: "2026-12-01T00:00:00Z" })], NOW)).toEqual(["focused", "old"]);
});

test("sessions carry project, null when the row has none", () => {
  const withProject = row("a", {}, { project: "alpha" });
  const without = row("b");
  const old = row("c");
  delete (old as Partial<RosterRow>).project;
  const built = sessions([withProject, without], [host({ agents: [row("d", {}, { project: "beta" }), old] })]).sessions;
  expect(built.map((s) => s.project)).toEqual(["alpha", null, "beta", null]);
});

test("hostColor is stable per devbox and leaves laptop uncoloured", () => {
  expect(hostColor("laptop")).toBeNull();
  expect(hostColor("obs")).toBe(hostColor("obs"));
  expect(hostColor("obs")).toMatch(/^#[0-9A-F]{6}$/);
  const colors = new Set(["obs", "iso", "climate", "mobile-login", "node-versions"].map(hostColor));
  expect(colors.size).toBeGreaterThan(1);
});