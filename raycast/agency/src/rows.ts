export type AgentView = {
  tmux: { socket: string; pane: string; session: string | null; window: number | string | null } | null;
  nvim: string;
  focused: boolean;
  jumpable?: boolean;
};

export type LiveRow = {
  activity: "starting" | "idle" | "working" | "stopping";
  model: string | null;
  mode: string | null;
  pendingApprovals: number;
  editors: number;
  views: AgentView[];
  lastFocusedAt?: string | null;
};

export type RosterRow = {
  agentId: string;
  cwd: string;
  createdAt: string;
  title: string | null;
  lastActivityAt: string | null;
  live: LiveRow | null;
  name?: string | null;
  project?: string | null;
};

export type RemoteHost = {
  hostId: string;
  hostname: string;
  name: string | null;
  state: "connecting" | "online" | "offline" | "outdated";
  agents: RosterRow[];
  error: string | null;
};

export type Session = {
  agentId: string;
  title: string;
  host: string;
  hostId: string | null;
  focusedNow: boolean;
  state: "approval" | "working" | "waiting" | "ended";
  approvals: number;
  mark: "jumpable" | "open" | "none";
  lastFocusedAt: string | null;
  createdAt: string;
  lastActivityAt: string | null;
  where: string | null;
  model: string | null;
  mode: string | null;
  cwd: string;
  project: string | null;
};

const PRESELECT_WINDOW_MS = 5000;

function hostLabel(host: RemoteHost): string {
  return host.name || host.hostname.split(".")[0];
}

function build(row: RosterRow, host: string, hostId: string | null): Session | null {
  const live = row.live;
  if (!live) return null;
  const views = live.views ?? [];
  const jumpable = views.filter((view) => view.jumpable === true);
  const picked = jumpable.find((view) => view.focused) ?? jumpable[0];
  const window = picked?.tmux?.window;
  const where = window == null ? null : hostId === null ? `laptop window ${window}` : `${host}, devbox window ${window}`;
  return {
    agentId: row.agentId,
    title: row.name || row.title || "Untitled",
    host,
    hostId,
    focusedNow: views.some((view) => view.focused),
    state: live.pendingApprovals > 0 ? "approval" : live.activity === "idle" ? "waiting" : "working",
    approvals: live.pendingApprovals,
    mark: jumpable.length > 0 ? "jumpable" : views.length > 0 || live.editors > 0 ? "open" : "none",
    lastFocusedAt: live.lastFocusedAt ?? null,
    createdAt: row.createdAt,
    lastActivityAt: row.lastActivityAt,
    where,
    model: live.model ?? null,
    mode: live.mode ?? null,
    cwd: row.cwd,
    project: row.project ?? null,
  };
}

export function sessions(local: RosterRow[], hosts: RemoteHost[]): { sessions: Session[]; unavailable: { host: string; reason: string }[] } {
  const list: Session[] = [];
  const unavailable: { host: string; reason: string }[] = [];
  for (const row of local) {
    const session = build(row, "laptop", null);
    if (session) list.push(session);
  }
  for (const host of hosts) {
    const label = hostLabel(host);
    if (host.state !== "online") {
      unavailable.push({ host: label, reason: host.error || host.state });
      continue;
    }
    for (const row of host.agents) {
      const session = build(row, label, host.hostId);
      if (session) list.push(session);
    }
  }
  return { sessions: list, unavailable };
}

function focusTime(session: Session, now: number): number | null {
  if (session.focusedNow) return now;
  if (!session.lastFocusedAt) return null;
  const parsed = Date.parse(session.lastFocusedAt);
  return Number.isNaN(parsed) ? null : parsed;
}

function created(session: Session): number {
  const parsed = Date.parse(session.createdAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function order(list: Session[], now: number): string[] {
  return list
    .map((session) => ({ session, focus: focusTime(session, now) }))
    .sort((a, b) => {
      if (a.focus !== null && b.focus !== null && a.focus !== b.focus) return b.focus - a.focus;
      if ((a.focus === null) !== (b.focus === null)) return a.focus === null ? 1 : -1;
      return created(b.session) - created(a.session);
    })
    .map((entry) => entry.session.agentId);
}

export function refreshed(previous: string[], next: Session[], prior: Map<string, Session>): Session[] {
  const byId = new Map(next.map((session) => [session.agentId, session]));
  const result: Session[] = [];
  for (const id of previous) {
    const current = byId.get(id);
    if (current) {
      result.push(current);
      continue;
    }
    const old = prior.get(id);
    if (old) result.push({ ...old, state: "ended", focusedNow: false, approvals: 0, mark: "none", where: null });
  }
  const known = new Set(previous);
  for (const session of next) if (!known.has(session.agentId)) result.push(session);
  return result;
}

export function preselect(ordered: Session[], now: number): string | undefined {
  const first = ordered[0];
  if (!first) return undefined;
  const second = ordered[1];
  if (!second) return first.agentId;
  const focus = focusTime(first, now);
  return focus !== null && now - focus <= PRESELECT_WINDOW_MS ? second.agentId : first.agentId;
}

const HOST_COLORS = ["#E06C75", "#D19A66", "#E5C07B", "#98C379", "#56B6C2", "#61AFEF", "#C678DD", "#F78FB3", "#A3BE8C", "#B48EAD"];

export function hostColor(host: string): string | null {
  if (host === "laptop") return null;
  let hash = 0;
  for (const char of host) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return HOST_COLORS[hash % HOST_COLORS.length]!;
}