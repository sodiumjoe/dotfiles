import {
  Action,
  ActionPanel,
  closeMainWindow,
  Color,
  Icon,
  List,
  PopToRootType,
  showToast,
  Toast,
  type Image,
} from "@raycast/api";
import { showFailureToast, useCachedState } from "@raycast/utils";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { useEffect, useRef, useState } from "react";
import { connect, type AcpClient } from "./acp";
import {
  detail,
  type ConversationExcerpt,
  type PermissionOffer,
} from "./detail";
import {
  hostColor,
  order,
  preselect,
  refreshed,
  sessions,
  type RemoteHost,
  type RosterRow,
  type Session,
} from "./rows";
import { runSwitch } from "./switch";

const REFRESH_MS = 2000;
const TIMEOUT_MS = 10000;

const STATE_ICON: Record<Session["state"], Image.ImageLike> = {
  approval: { source: Icon.ExclamationMark, tintColor: Color.Orange },
  working: { source: Icon.Hourglass, tintColor: Color.Blue },
  waiting: { source: Icon.CheckCircle, tintColor: Color.Green },
  ended: { source: Icon.CircleDisabled, tintColor: Color.SecondaryText },
};

type Unavailable = { host: string; reason: string };
type Offers = { list: PermissionOffer[] | "unavailable"; loading: boolean };

const run = promisify(execFile);

function accessories(session: Session): List.Item.Accessory[] {
  const result: List.Item.Accessory[] = [];
  const time = session.focusedNow
    ? Date.now()
    : Date.parse(session.lastFocusedAt ?? session.createdAt);
  if (!Number.isNaN(time))
    result.push({
      date: new Date(time),
      tooltip: session.lastFocusedAt ? "Last focused" : "Started",
    });
  if (session.mark !== "jumpable")
    result.unshift({
      icon: { source: Icon.EyeDisabled, tintColor: Color.SecondaryText },
      text: { value: "not open", color: Color.SecondaryText },
      tooltip:
        session.mark === "open"
          ? "Open in a Neovim it can't switch to"
          : "Not open in any editor",
    });
  if (session.project)
    result.push({ tag: { value: session.project }, tooltip: "Project" });
  result.push({
    tag: { value: session.host, color: hostColor(session.host) ?? Color.PrimaryText },
    tooltip: session.hostId === null ? "This laptop" : "Devbox",
  });
  return result;
}

function offersFor(
  session: Session,
  offers: Offers,
): PermissionOffer[] | "loading" | "unavailable" {
  const found =
    Array.isArray(offers.list) &&
    offers.list.some((offer) => offer.ref.target.agentId === session.agentId);
  return offers.loading && !found ? "loading" : offers.list;
}

async function showFailure(text: string) {
  const [title, ...rest] = text.split("\n");
  await showToast({
    style: Toast.Style.Failure,
    title,
    message: rest.length > 0 ? rest.join("\n") : undefined,
  });
}

export default function Command() {
  const [list, setList] = useState<Session[] | null>(null);
  const [unavailable, setUnavailable] = useState<Unavailable[]>([]);
  const [down, setDown] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [showingDetail, setShowingDetail] = useCachedState(
    "showing-detail",
    false,
  );
  const toggleDetail = (
    <Action
      title={showingDetail ? "Hide Details" : "Show Details"}
      icon={Icon.Sidebar}
      shortcut={{ modifiers: ["cmd"], key: "d" }}
      onAction={() => setShowingDetail(!showingDetail)}
    />
  );
  const [offers, setOffers] = useState<Offers>({ list: [], loading: true });
  const [excerpts, setExcerpts] = useState<Record<string, ConversationExcerpt>>(
    {},
  );
  const selected = useRef<string | undefined>(undefined);
  const fetchExcerpt = useRef<() => void>(() => {});
  const switching = useRef(false);

  useEffect(() => {
    let stopped = false;
    let client: AcpClient | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let ids: string[] | null = null;
    let prior = new Map<string, Session>();
    let refreshing = false;
    let approvalsKey: string | null = null;
    let approvalsSeq = 0;
    let excerptBusy = false;
    let excerptQueued = false;

    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };

    const fetchApprovals = (acp: AcpClient) => {
      const seq = ++approvalsSeq;
      setOffers((current) => ({ ...current, loading: true }));
      acp
        .request<{
          pending: PermissionOffer[];
        }>("agency/approvals", {}, TIMEOUT_MS)
        .then(
          (result) => {
            if (!stopped && seq === approvalsSeq)
              setOffers({ list: result.pending, loading: false });
          },
          () => {
            if (!stopped && seq === approvalsSeq)
              setOffers({ list: "unavailable", loading: false });
          },
        );
    };

    const excerpt = () => {
      if (stopped || !client) return;
      if (excerptBusy) {
        excerptQueued = true;
        return;
      }
      const id = selected.current;
      const session = id === undefined ? undefined : prior.get(id);
      if (!session) return;
      const { agentId, hostId } = session;
      excerptBusy = true;
      client
        .request<ConversationExcerpt>(
          "agency/excerpt",
          hostId === null
            ? { agentId, turns: 2 }
            : { agentId, turns: 2, hostId },
          TIMEOUT_MS,
        )
        .then(
          (result) => {
            if (!stopped)
              setExcerpts((current) => ({ ...current, [agentId]: result }));
          },
          () => {
            if (!stopped)
              setExcerpts((current) =>
                current[agentId]
                  ? current
                  : {
                      ...current,
                      [agentId]: {
                        turns: [],
                        reason: "Conversation unavailable",
                      },
                    },
              );
          },
        )
        .finally(() => {
          excerptBusy = false;
          if (excerptQueued) {
            excerptQueued = false;
            excerpt();
          }
        });
    };
    fetchExcerpt.current = excerpt;

    const refresh = async () => {
      const acp = client;
      if (stopped || refreshing || !acp) return;
      refreshing = true;
      try {
        const [roster, remotes] = await Promise.all([
          acp.request<{ agents: RosterRow[] }>("agency/roster", {}, TIMEOUT_MS),
          acp.request<{ hosts: RemoteHost[] }>(
            "agency/remotes",
            {},
            TIMEOUT_MS,
          ),
        ]);
        if (stopped) return;
        const now = Date.now();
        const built = sessions(roster.agents, remotes.hosts);
        const first = ids === null;
        const next = refreshed(
          ids ?? order(built.sessions, now),
          built.sessions,
          prior,
        );
        ids = next.map((session) => session.agentId);
        prior = new Map(next.map((session) => [session.agentId, session]));
        if (first) {
          const pick = preselect(next, now);
          selected.current = pick;
          setSelectedId(pick);
        }
        setList(next);
        setUnavailable(built.unavailable);
        const key = next
          .filter((session) => session.approvals > 0)
          .map((session) => `${session.agentId}:${session.approvals}`)
          .join(",");
        if (key !== approvalsKey) {
          approvalsKey = key;
          fetchApprovals(acp);
        }
        excerpt();
      } catch {
      } finally {
        refreshing = false;
      }
    };

    connect((cmd, args, env) => spawn(cmd, args, { env })).then(
      (acp) => {
        if (stopped) {
          acp.close();
          return;
        }
        client = acp;
        acp.closed.then(() => {
          if (!stopped) setDown(true);
          stop();
        });
        refresh();
        timer = setInterval(refresh, REFRESH_MS);
      },
      () => {
        if (!stopped) setDown(true);
        stop();
      },
    );

    return () => {
      stop();
      client?.close();
    };
  }, []);

  async function switchTo(session: Session) {
    if (switching.current) return;
    switching.current = true;
    try {
      const result = await runSwitch(session.agentId);
      if (!result.ok) {
        await showFailure(result.message);
        return;
      }
      try {
        await run("/usr/bin/open", ["-a", "Ghostty"]);
      } catch (error) {
        await showFailureToast(error, {
          title: "Couldn't bring Ghostty forward",
        });
        return;
      }
      if (result.notShown)
        await showFailure("Switched, but could not show the session");
      await closeMainWindow({ popToRootType: PopToRootType.Immediate });
    } finally {
      switching.current = false;
    }
  }

  if (down) {
    return (
      <List>
        <List.EmptyView
          icon={Icon.Warning}
          title="Agency Handler is not running"
        />
      </List>
    );
  }

  return (
    <List
      isShowingDetail={showingDetail}
      isLoading={list === null}
      selectedItemId={selectedId}
      onSelectionChange={(id) => {
        setSelectedId(undefined);
        selected.current = id ?? undefined;
        fetchExcerpt.current();
      }}
      searchBarPlaceholder="Search Agency sessions"
    >
      {(list ?? []).map((session) => {
        const { markdown, metadata } = detail(
          session,
          offersFor(session, offers),
          excerpts[session.agentId] ?? "loading",
        );
        return (
          <List.Item
            key={session.agentId}
            id={session.agentId}
            title={session.title}
            keywords={session.project ? [session.host, session.project] : [session.host]}
            icon={STATE_ICON[session.state]}
            accessories={accessories(session)}
            detail={
              <List.Item.Detail
                markdown={markdown}
                metadata={
                  <List.Item.Detail.Metadata>
                    {metadata.map((entry) => (
                      <List.Item.Detail.Metadata.Label
                        key={entry.label}
                        title={entry.label}
                        text={entry.text}
                      />
                    ))}
                  </List.Item.Detail.Metadata>
                }
              />
            }
            actions={
              <ActionPanel>
                {session.mark === "jumpable" && session.state !== "ended" ? (
                  <Action
                    title="Switch to Session"
                    icon={Icon.ArrowRight}
                    onAction={() => switchTo(session)}
                  />
                ) : null}
                {toggleDetail}
              </ActionPanel>
            }
          />
        );
      })}
      {unavailable.map((entry) => (
        <List.Item
          key={`host:${entry.host}`}
          id={`host:${entry.host}`}
          title={entry.host}
          subtitle="Unavailable"
          icon={{ source: Icon.WifiDisabled, tintColor: Color.SecondaryText }}
          detail={
            <List.Item.Detail
              markdown={`**${entry.host}**\n\n${entry.reason}`}
            />
          }
          actions={<ActionPanel>{toggleDetail}</ActionPanel>}
        />
      ))}
    </List>
  );
}