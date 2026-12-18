import { expect, test } from "vitest";
import { detail, type PermissionOffer } from "./detail";
import type { Session } from "./rows";

const session: Session = {
  agentId: "a1",
  title: "Fix bug",
  host: "laptop",
  hostId: null,
  focusedNow: false,
  state: "approval",
  approvals: 1,
  mark: "jumpable",
  lastFocusedAt: "2026-12-16T11:00:00Z",
  createdAt: "2026-12-15T09:30:00Z",
  lastActivityAt: "2026-12-16T11:30:00Z",
  where: "laptop window 3",
  model: "opus",
  mode: "default",
  cwd: "/work/repo",
  project: null,
};

const offer: PermissionOffer = { ref: { target: { agentId: "a1" } }, title: "Run command", subject: { command: "rm -rf build" } };

test("detail lists Project after Host, None without one", () => {
  const labels = (s: Session) => detail(s, [], null).metadata;
  expect(labels(session)[2]).toEqual({ label: "Project", text: "None" });
  expect(labels({ ...session, project: "alpha" })[2]).toEqual({ label: "Project", text: "alpha" });
});

test("a pending offer is shown", () => {
  const other: PermissionOffer = { ref: { target: { agentId: "zz" } }, title: "Other", subject: {} };
  const { markdown } = detail(session, [other, offer], null);
  expect(markdown).toContain("Run command");
  expect(markdown).toContain('{"command":"rm -rf build"}');
  expect(markdown).not.toContain("Other");
});

test("a subject with backticks is fenced longer than its longest backtick run", () => {
  const ticks: PermissionOffer = { ...offer, subject: { command: "echo `date` ```x```" } };
  const { markdown } = detail(session, [ticks], null);
  expect(markdown).toContain('\n\n````\n{"command":"echo `date` ```x```"}\n````');
});

test("approvals without an offer say Needs approval (details unavailable)", () => {
  for (const offers of [[], "unavailable", [{ ...offer, ref: { target: { agentId: "zz" } } }]] as const) {
    expect(detail(session, offers as any, null).markdown).toContain("Needs approval (details unavailable)");
  }
  expect(detail({ ...session, approvals: 0 }, [], null).markdown).not.toContain("Needs approval");
});

test("the excerpt is quoted", () => {
  const { markdown } = detail({ ...session, approvals: 0 }, [], {
    turns: [
      { role: "user", text: "fix it\nplease" },
      { role: "agent", text: "done" },
    ],
    reason: null,
  });
  expect(markdown).toContain("**You**\n\n> fix it\n> please");
  expect(markdown).toContain("**Agent**\n\n> done");
});

test("metadata lists the labels in order", () => {
  const { metadata } = detail(session, [], null);
  expect(metadata.map((m) => m.label)).toEqual(["State", "Host", "Project", "Open in", "Model", "Mode", "Directory", "Last focused", "Last active", "Started"]);
  expect(metadata[0].text).toBe("Needs approval (1)");
  expect(detail({ ...session, approvals: 0, state: "working" }, [], null).metadata[0].text).toBe("Working");
  expect(metadata[3].text).toBe("laptop window 3");
  expect(metadata[9].text).toBe("2026-12-15 09:30 UTC");
});
