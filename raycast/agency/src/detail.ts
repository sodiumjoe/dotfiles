import type { Session } from "./rows";

export type PermissionOffer = {
  ref: { target: { agentId: string } };
  title: string;
  subject: object;
};

export type ConversationExcerpt = {
  turns: { role: "user" | "agent"; text: string }[];
  reason: string | null;
};

const STATE_TEXT: Record<Session["state"], string> = {
  approval: "Needs approval",
  working: "Working",
  waiting: "Waiting for input",
  ended: "Ended",
};

function compact(subject: object): string {
  const text = JSON.stringify(subject) ?? "";
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function time(value: string | null): string {
  if (!value) return "Never";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function detail(
  session: Session,
  offers: PermissionOffer[] | "loading" | "unavailable",
  excerpt: ConversationExcerpt | "loading" | null,
): { markdown: string; metadata: { label: string; text: string }[] } {
  const parts: string[] = [`**${session.title}**`];

  if (session.approvals > 0) {
    const mine = Array.isArray(offers) ? offers.filter((offer) => offer.ref.target.agentId === session.agentId) : [];
    if (mine.length > 0) {
      parts.push(mine.map((offer) => `**Needs approval:** ${offer.title}\n\n${fenced(compact(offer.subject))}`).join("\n\n"));
    } else if (offers === "loading") {
      parts.push("**Needs approval** (loading)");
    } else {
      parts.push("**Needs approval (details unavailable)**");
    }
  }

  if (excerpt === "loading") {
    parts.push("_Loading conversation…_");
  } else if (excerpt) {
    if (excerpt.turns.length === 0) {
      parts.push(`_${excerpt.reason ?? "No conversation available"}_`);
    } else {
      parts.push(excerpt.turns.map((turn) => `**${turn.role === "user" ? "You" : "Agent"}**\n\n${quote(turn.text)}`).join("\n\n"));
    }
  }

  return {
    markdown: parts.join("\n\n"),
    metadata: [
      { label: "State", text: session.approvals > 0 ? `${STATE_TEXT[session.state]} (${session.approvals})` : STATE_TEXT[session.state] },
      { label: "Host", text: session.host },
      { label: "Project", text: session.project ?? "None" },
      { label: "Open in", text: session.where ?? "Not open in a pane" },
      { label: "Model", text: session.model ?? "Unknown" },
      { label: "Mode", text: session.mode ?? "Unknown" },
      { label: "Directory", text: session.cwd },
      { label: "Last focused", text: session.focusedNow ? "Now" : time(session.lastFocusedAt) },
      { label: "Last active", text: time(session.lastActivityAt) },
      { label: "Started", text: time(session.createdAt) },
    ],
  };
}
