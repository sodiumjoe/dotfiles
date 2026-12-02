# Agency

Agency owns persistent local agent processes and exposes them to native Agentic through ACP. Agentic owns the chat, context, configuration, tools, and permission UI. The Handler owns logical session identity, provider connections, process supervision, turn arbitration, and restore on demand. Multiple agents may run in the same directory, and multiple editors may attach to one agent.

## Getting started

Use Node 24.13.0 and the existing pinned lockfile. Build from `agency/` with `npm ci` and `npm run build`, or reuse an existing installation and run only the build. The existing dotfiles deployment provides `~/bin/agy`, which resolves the repository through its symlink chain and uses the pinned Node runtime. It never installs dependencies or builds implicitly.

The production launch contracts qualify Codex ACP 2.6.0 and Claude ACP 0.102.0 with Claude Agent SDK 0.3.321. These dependencies are exactly pinned in `node-bin/`; other launch versions are rejected. Restore uses the current contract with the agent's native session, and re-applies the model and mode recorded in the provider's session file.

Agency derives enabled Codex and Claude provider configurations in memory when `catalog/providers.json` is absent. Codex uses this repository's `home/bin/acp-codex` wrapper and `~/.codex/config.toml`. Claude uses the pinned Agent SDK's platform-specific native executable, the installed Claude ACP and Agent SDK metadata, and `~/.claude/settings.json`. Direct native execution avoids shell-wrapper process-identity races during discovery. Both providers resolve deployed symlink targets to canonical paths. Discovery, launches, Restore, and backend defaults use the same reader. The runtime works without a prior bootstrap configuration step or a profile file.

An optional private `catalog/providers.json` overrides the default completely. Its location is `${XDG_STATE_HOME:-$HOME/.local/state}/agency/hosts/<host-key>/catalog/providers.json`. Explicit empty or disabled configurations remain authoritative; `{"version":1,"providers":[]}` disables both standard providers. An existing Codex-only override must include an enabled `claude-agent-acp` profile to expose Claude. Malformed, symlinked, or insecure overrides produce an error naming the file and the failed check, and never fall back to defaults. Existing profiles from older bootstrap runs remain overrides. Agency and bootstrap do not generate or delete these files automatically.

Bootstrap validates the default backend's enabled provider and compatible installed files before starting the Handler. The validation command does not launch a provider, authenticate, refresh models, or write provider configuration.

Missing or incompatible dependencies produce an unavailable error; Agency does not install or upgrade them. Backend-native login remains outside Agency. Log in with `claude` before starting Claude sessions. Interactive ACP authentication is not implemented. Claude uses the named `claude-agent-acp` package binary rather than its library entry point.

After a manual build, the same optional validation check is available from the dotfiles repository root:

```bash
"${NODENV_ROOT:-$HOME/.nodenv}/versions/24.13.0/bin/node" agency/dist/scripts/setup-provider.js
```

A custom installation can supply its own private `catalog/providers.json`. Validation checks the resolved default backend and leaves explicit configuration unchanged.

Neovim runs `agy status` before each ACP connection to start or connect to the Handler automatically. Successful status output is withheld from the ACP stream; startup failures are reported on stderr and prevent the connection attempt. Outside Neovim, run `agy status` before using `agy acp`. Neovim requires the built Agency package, `agy` on its inherited `PATH`, and the existing Agentic and Snacks plugins. Agentic is the `sodiumjoe/agentic.nvim` fork on branch `sodium`, pinned in `home/.config/nvim/lazy-lock.json`; the integration does not modify its installed files.

After a failed ACP connection exits, the next Agency request reconnects the cached client and discards stale readiness callbacks. Handler startup and ACP connection retries do not restore stopped provider sessions automatically.

After deploying the source configuration through the normal dotfiles workflow, start a new editor in the intended project directory. `<leader>ac` opens the current native Agency conversation or creates a backend-default session when no matching agent exists. `<leader>an` selects a backend for another conversation. The editor has exactly one enabled ACP provider, `agency`, running `agy status` followed by `agy acp`; selecting a backend does not switch or enable a direct editor provider.

Source builds do not deploy configuration or restart existing editors, Handlers, or providers. An existing Handler needs a normal restart to load updated runtime code.

## Backend defaults and environment

Absent an explicit backend configuration, Agency offers the enabled resolved production providers, including the runtime defaults when no profile override exists. Claude is the default whenever it is enabled, and it starts on the `opus` model; Codex becomes the default only for a Codex-only installation. Codex's default environment includes `INITIAL_AGENT_MODE=agent-full-access` and `MODEL_PROVIDER=litellm`; its initial mode is `agent-full-access`. Caller environment values take precedence over backend defaults. For Codex startup and Restore, Agency derives `CODEX_PATH` from the resolved provider profile executable at the final adapter spawn, overriding any backend or caller value. Discovery uses that same profile executable. Existing `CODEX_PATH` settings remain readable but cannot select another Codex launcher. To use a wrapper such as `~/bin/acp-codex`, configure its actual absolute path as the profile executable. Paths containing spaces are passed intact without shell expansion. A wrapper can select a nested executable through PATH or bootstrap logic; Agency does not track that nested executable. For Claude startup and Restore, Agency similarly binds `CLAUDE_CODE_EXECUTABLE` to the declared profile executable. Claude's only imposed initial setting is the `opus` model; it retains its native effort and permission defaults, and a model chosen in the editor still replaces it. Model and reasoning choices come from the provider rather than global Agentic overrides. The old read-only/high/deny-all editor policy is not imposed on ordinary ACP sessions.

The shared `acp-codex` wrapper launches `/deploy/codex-wrapper-hosts/current/bin/codex` on hosts with that deployment root and uses `codex` from PATH elsewhere. Keep the profile pointed at the wrapper's actual file path, so new launches follow deployment updates instead of retaining a resolved deployment path.

An optional private `catalog/backends.json` overrides backend defaults. It uses this shape; paths in environment values must be actual absolute paths, not shell-expanded placeholders:

```json
{
  "version": 1,
  "defaultBackendId": "codex-acp",
  "backends": [{
    "id": "codex-acp",
    "args": [],
    "environmentDefaults": {},
    "initial": { "modeId": "agent-full-access" },
    "compatibilityId": "codex-acp-2.6"
  }]
}
```

Each native start samples the caller environment. A restore from the editor uses the environment its connection reported when it connected; `agy restore` samples its own. Environment values are transient and are not persisted. After merging backend defaults, the Handler overrides both `NVIM` and `NVIM_SOCKET_PATH` with a private editor RPC socket for that provider generation. Its path remains stable when editors attach or disconnect.

Only configured, enabled, technically compatible backends are available. Codex and Claude are production backends. A Claude entry requires its enabled profile, backend, and exact compatible dependencies; saved history alone does not enable it. An existing explicit Codex-only `backends.json` must also include Claude with compatibility ID `claude-agent-acp-0.102`. Source builds do not restart a running Handler; stop its live sessions normally before restarting to load a newly added contract.

## Neovim commands

| Mapping | Command |
| --- | --- |
| `<leader>ac` | `AgencyCurrent` |
| `<leader>an` | `AgencyNew` |
| `<leader>ae` | `AgencySettings` |
| `<leader>af` | `Agency` active-agent picker |
| `<leader>as` | `AgencyStop` |
| `<leader>ao` | `AgencyOpen` |
| `<leader>aa` | Add file or selection |
| `<leader>ad` | Add line diagnostics |
| `<leader>aD` | Add buffer diagnostics |
| `<leader>ai` | Submit annotations and switch to Conversation |
| `<leader>ar` | Agency saved-session picker |
| `<leader>aR` | `AgencyReload` |
| `<leader>ap` | Project file picker |

Additional commands are `AgencyAttach <agent-id>`, `AgencyRestore <agent-id>`, `AgencyDetach`, `AgencyCancel`, `AgencyInspect`, and `AgencyTranscript`. Current toggles the current native widget, selects exact-cwd live agents, or creates a default session when there are none. Starting agents and read failures do not count as none. New permits another agent in the same directory. Opening an already displayed logical session focuses its existing native manager; it does not create a competing subscriber. Several sessions can be open at once on the same cached Agency client; each is tracked by its session rather than by the tab that shows it. Transcript shows the full conversation of the current session as a read-only markdown buffer in the document window. The chat itself drops its oldest turns when it grows long and marks the cut on line 1; pressing `<CR>` there does the same as `:AgencyTranscript`. The Handler reads the last 64 MiB of the session file, replies with the newest turns that fit in 6 MiB, and says when older turns were not kept.

When several active conversations match the current directory, `<leader>ac` shows their titles, backend/model, working directory, and activity. The preview includes the full title, agent identity, and available branch, plan, and environment metadata. Selecting a conversation waits for the picker windows to close before attaching; cancelling preserves the existing agents. A single match opens directly, and an already attached conversation still toggles its panel.

`<leader>ap` previews projects and opens the selected `project.md` without creating a session or changing the attached agent. `<leader>af` lists live agents across directories in the current Handler generation, including agents with active turns. Ready rows attach to the exact selected generation; Starting and stopping rows are inspectable, including before process ownership and during cleanup. Stopped and recoverable Agency sessions belong in `<leader>ar`. The list uses aligned columns for a bracketed devbox label, conversation title, and compact status. Local rows use `[local]`; remote labels are the devbox names the laptop Handler reads from `pay remote list -a --raw`, matched by the enrolled SSH hostname; a host without a name is labelled by the first part of its hostname. Labels and titles shorten to fit the list width while full titles, names, backend/model, working directory, activity, and editor connection remain in the preview and searchable metadata. Connection diagnostics appear below sessions, including while filtering. Hostnames stay in previews rather than filling the list. Each unavailable host has its own row, showing when it went offline, that it needs an update, or that it is still connecting. The Handler runs the listing hourly while hosts are enrolled, and within a minute after a host goes offline; a failed listing (for example, expired 2FA) changes nothing and is logged as `remote_listing_failed`. A host is treated as deleted when it is unreachable and missing from a complete listing taken after it went offline that includes another enrolled host in the same domain. It is logged as `remote_host_deleted` with its last known agents, and unenrolled. A box restored with `pay remote recover` enrolls again the next time `remotes` connects to it. A listing with a box that has no host and is not scheduled for deletion unenrolls nothing. A box enrolled by hand in the same domain as your devboxes but missing from your listing, such as a teammate's devbox, is treated as deleted after an outage; enroll it under an SSH alias without that domain to keep it. Full identifiers and environment metadata appear in the preview. Titles survive editor disconnects while the Handler retains the conversation. "Open in this session" identifies the current editor connection; "Available to open" identifies other live agents. Cleanup evidence remains in diagnostics. Attachment waits until every picker window has closed. Each opening queries each source once. Local rows appear as soon as the local read finishes; remote rows and diagnostics are added once the host read finishes. This final addition preserves the highlighted item and search text; Attach and Stop pause briefly while the list is rebuilt. The completed snapshot stays fixed. Reopen `<leader>af` to fetch a fresh snapshot. An empty active picker creates nothing. The active picker can stop the selected agent, but new-session creation and saved-session restoration use their separate entry points.

`<leader>an`, `agentic.switch_provider()`, and `agentic.new_session_with_provider()` select an Agency backend and model before creating a conversation. Effort and permissions use the backend’s configured defaults; creation does not prompt for them. Model selection shows the backend's models, read through the provider's own listing call once per Handler and kept in memory; when the listing fails, the picker shows the failure and the configured defaults remain selectable. Session creation validates the selected model and configured settings against the provider. An incompatible configured default reports an unsupported selection rather than silently substituting another value. Configuration edits apply to the next launch. Cancelling any selection preserves the existing conversation. Codex and Claude model and reasoning choices use ordinary ACP configuration options. Claude uses `model`, `effort`, and `mode`; available values come from the native session. Codex modes include full access.

`/new` inherits the current session's backend and uses its backend defaults for the new conversation. `<leader>ae` / `:AgencySettings` selects a setting and then one of the attached provider’s supported values, with current values shown first. It exposes native configuration options, including effort and permission mode, with legacy mode support when needed. It requires an attached agent and creates no conversation. Cancelled, superseded, or stale selections change nothing. Changes apply to the shared agent, while future sessions continue using backend defaults. Changes propagate to all attached editors and update restorable settings. Live attachment preserves current configuration rather than applying the reconnecting editor's defaults.

Native code selections, file references, and diagnostics own context capture. Structured ACP content is preserved. Annotations are in-memory editor notes on line ranges (`<leader>cc`), lost on restart. `<leader>ai` sends one block per annotation with the file, lines, quoted text and note. Accepted admission clears only the annotations that were sent and are unchanged since capture, and switches the layout to Conversation when the tab and session are still the ones in use at send time (from Split this closes the other splits in the tab, like `<leader>ac` from Document, including review diff windows); busy or rejected admission leaves them and the layout intact, and subsequent annotation edits survive. Pending native context survives live loading. Changing the editor cwd does not retarget an attached session or its relative file links.

## Shared sessions and lifecycle

Both pickers open at once and show "(loading…)" in the title until their data arrives. `<leader>af` lists running agents on this machine and on enrolled devboxes. `<leader>ar` lists the stopped local agents in the index. When there are none, the restore picker shows an empty list. Each row shows the host, the title, the backend and model, the time since the last activity, and the status, with the most recently active agent first. A live agent's title and last activity come from the Handler's memory, updated when a turn is submitted and when it finishes; a stopped agent's come from its provider session file, where the title is the first real prompt and the time is the file's last modification. Attaching an editor does not change them, so reloading or restarting the editor does not reorder agents. Selecting a stopped agent restores it.

The preview ends with the last few turns of the conversation, at most 8 turns of about 600 characters each, and the editor requests 4. `agy excerpt AGENT_UUID` returns them for a local agent; a remote row's preview comes from the laptop Handler over its bridge. A running agent's turns come from the Handler's retained conversation, and a stopped agent's turns come from the provider's history file on the Handler's machine, reading its last 1 MiB, and further back up to 16 MiB when that tail contains no prompt. Codex files are under `CODEX_HOME/sessions` (default `~/.codex/sessions`). Claude files are under `CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`). Injected instruction blocks such as `<system-reminder>` and `<environment_info>` are dropped from the turns. A devbox serves excerpts and activity times only after it is redeployed with this build. Until then, its rows have no age and the preview says "Excerpt unavailable: update this devbox".

Every attached editor may submit ordinary ACP prompts during ongoing work. The Handler forwards each distinct submission once, without automatic cancellation, steering conversion, or a scheduling queue. The provider determines how additional input affects its work and can return a request error without terminating the session. Responses remain associated with their requests; the session stays working until all outstanding prompt requests settle. The legacy bounded text API remains exclusive because the shared output stream does not identify which request produced each chunk. The submitting editor displays its local input once, while other attachments and replay receive the same input. Retained transcript events are never prepended to another prompt. A lost response is not proof of rejection and never causes automatic redispatch.

Closing a tab, destroying a view, switching sessions, exiting Neovim, losing the endpoint, or `AgencyDetach` removes that attachment only. It does not cancel or stop the provider. A later attachment receives retained display history, current configuration, active-turn state, and subsequent updates. Truncated retained history has a visible marker.

`AgencyCancel` sends the provider’s session-wide cancellation and leaves the provider available. Either attached editor can cancel. The request references an observed outstanding submission; a completed submission cannot authorize cancellation of later work. Cancellation grace tracks only requests outstanding when cancellation was sent. An uncooperative provider can fail after the cancellation grace window; closing an editor does not invoke that policy.

`AgencyStop` confirms and stops the exact logical agent, Handler generation, and provider generation, then verifies owned-process cleanup. After the owned leader exits, cleanup waits within its existing absence budget for lingering members and transient platform observations to settle, then requires two consecutive complete group and captured-generation absence checks. This waiting stage sends no further signals. Confirmed process absence and settled prompt callbacks release live conversation, turn, editor, and native-session resources. A stop whose cleanup cannot be verified fails `UNAVAILABLE`, and that agent is not started again until the Handler restarts. A stopped agent is restored when an editor loads it or a prompt addresses it, using its index entry's directory and native session with the caller's current environment. Logical identity remains stable; provider generation rotates. Old attachment mutations are rejected until a live load binds the new generation. A failed restore never starts a replacement conversation.

## Reloading after code changes

`:AgencyReload` applies Agency changes from the main checkout. It runs these steps:

1. Build Agency.
2. Compare the running Handler's `distDigest` in `agy status` with `agency/dist/build-manifest.json`. When they differ, or when the Handler reports no `distDigest`, run `agy restart`.
3. Reload the editor's Agency Lua, rolling back to the previous modules if the new ones fail to load. If the rollback also fails, the summary says so and Neovim must be restarted.
4. Rebind each open Agency session to its agent in place. The restart handed the live agents to the new Handler, so their sessions find them live. A session is counted as rebound only once its load succeeds; a failed or timed-out load is named in the summary.

`:AgencyReload!` always restarts the Handler. It also names any Lua file in `home/.config/nvim` that bootstrap hasn't linked into the live config yet, because the editor can't load a new file until it is linked. A second `:AgencyReload` while one is running is refused with a notification.

When the Handler restarts underneath an editor, for example through `agy restart` from `devboxes-update` or another Neovim's `:AgencyReload`, the editor's `agy acp` process exits with status 0 because the Handler closed its socket, so the editor reports no provider failure. A socket error or a connection closed without a clean end still exits with status 70 and its error message. Instead of a failure, if it has Agency sessions open and no reload of its own is running, it shows "The Agency Handler connection ended; reconnecting…" and lists agents until every open session's agent is live again, which can take a few seconds while the new Handler restores the handed-off agents. It waits at most 30 seconds. It then rebinds the sessions the same way `:AgencyReload` does and replaces the notice with the summary, for example "Reconnected to the Agency Handler: 1 session rebound". A session whose agent is still not live is reported as stopped; reopen it with `<leader>ar`. If the agent list cannot be read within the 30 seconds, the notice says the Handler is unavailable and suggests `:AgencyReload`. A prompt, load or setting change sent while the editor is disconnected fails at once with "the Agency Handler is not connected" instead of waiting for a reply that cannot come, and a rejected prompt's text is put back in the input.

`agy restart [--timeout SECONDS]` hands the live agents to a new Handler. It sends `agy shutdown --stop-agents --require-idle`, which the Handler refuses with `BUSY` while any agent is running a turn, starting, stopping or changing a setting; `agy restart` repeats it every second for up to 300 seconds by default. When the Handler accepts, it writes `handoff.json` in its state directory, listing each prompted live agent with its index fields (backend, native session ID, directory) and its current model and mode, plus the boot ID and the time, then stops the agents and exits. If the shutdown fails after it has begun stopping agents, the file is deleted; those agents stay stopped and are restored when next used. The next Handler reads the file at startup and deletes it. It uses the file only when it was written in the same boot and at most ten minutes ago; otherwise it logs `handoff_ignored` with the reason. It drops and logs any entry that is not valid, writes each listed agent's index entry if it is missing, reports ready, and then restores the agents in the background with their model and mode. A request for one of those agents while it is being restored waits for that same restore. An agent that cannot be restored is logged as `handoff_restore_failed` and stays stopped. `agy agents` reports the handoff's progress in `handoff` (`fromGeneration`, `agents`, `pending`, `failed`), and `agy restart` waits on it, up to its timeout, before it replies: the result lists each handed-off agent in `agents` with `outcome` `restored`, `failed` with its failure, or `restoring` if the timeout passed first. This works even when another client started the new Handler first. Running `agy shutdown --stop-agents --require-idle` by hand hands off the same way. An agent that was never prompted has no session file and is not handed off. `--resume` is accepted for editors that predate this behavior and does nothing. A `restart-pending.json` left by an older build is deleted.

The first start against an index that has never been migrated waits for that migration before it reports ready, so the first `agy agents` lists every migrated agent. An agent stopped some other way, for example by a reboot, is restored when an editor loads it or `agy prompt` addresses it. That restore re-applies the last model and mode recorded in the provider's session file: `model` and `permissionMode` in a Claude transcript, and `model` with the approval and sandbox policy in a Codex rollout's `turn_context`. A Claude transcript records the full model ID, such as `claude-opus-5-5`; restore selects the alias that resolves to it, such as `opus`, preferring a named alias over `default`. A setting the file does not record comes back as the provider default, and a recorded value the provider no longer offers is logged as `setting_not_restored`.

### Upgrading from a Handler that predates live requests

A Handler built before the live requests closes their sockets unanswered, and every new `agy` request against it fails with `UNAVAILABLE` naming this step. Upgrade once: run `:AgencyReload` in one Neovim, then restart any other Neovim windows. The old Handler accepts the same shutdown request, but it writes no handoff, so its agents come back stopped and are restored when an editor loads them or a prompt addresses them.

When `agy restart` fails, the `:AgencyReload` summary names the error. The failures are:

- `BUSY`: an agent was still working when the timeout expired. Nothing was stopped and the editor reloads nothing. Run `:AgencyReload` again after the turn ends.
- `UNAVAILABLE`: the old Handler stopped but the new one failed to start. Fix the cause, then run `agy status` or `:AgencyReload` again.
- `INCOMPLETE`: the shutdown did not complete and the old Handler is still running, or the new Handler runs a different build than `dist`.

Except for a plain `BUSY`, these failures can leave the Handler or its agents changed, so the editor checks `agy status` again. When the Handler runs the new build, or no Handler answers, the editor reloads its Lua and rebinds each session. When the old Handler is still running, the editor rebinds the sessions with the Lua it already has and says that the Lua was not reloaded, because new editor code must not talk to an old Handler.

A rebind redraws the conversation from the Handler's retained history, so the chat loses its scroll position and manual folds. A session whose agent is no longer known to the Handler keeps its view and is counted in the summary. The digest covers all of `dist`, including compiled tests and scripts, so an edit to Agency tests also triggers a Handler restart. Agency sessions in other Neovim instances reconnect the usual way. Changes in worktrees take effect only after they are merged into `~/.dotfiles`, because `agy` runs from there.

## Editor RPC routing

Agency editors advertise their current `vim.v.servername` in `_meta.agency.editor` on new, load, and prompt requests. The first outstanding submission captures its submitting attachment and current socket until every outstanding request settles. Provider commands using `NVIM` or `NVIM_SOCKET_PATH` reach that editor through a transparent Unix stream proxy. Another editor attaching, retrying a duplicate submission, or submitting during work cannot redirect those callbacks. The proxy forwards RPC traffic in both directions without decoding it. A listener failure disables editor RPC while leaving conversation turns available. New connections use the pinned editor at connection time; background commands that outlive all outstanding requests require an explicit editor target.

Detach, disconnect, same-session reload, cancellation, settlement of all outstanding requests, and provider termination close the pinned RPC connections. A replacement attachment cannot resume editor routing for an existing turn; its next accepted turn can use the same provider and proxy path. A failed command is not retried automatically. Commands outside a turn require an explicit editor target, e.g. setting `NVIM_SOCKET_PATH` to the real editor socket for that command. A prompt that omits editor metadata inherits its attachment’s registered address. An attachment without a registered editor address has no automatic route. Editor addresses remain transient and Agency metadata is stripped from provider requests and retained prompts.

Source builds do not alter existing provider environments. Activating routing for an existing provider requires deploying the updated Handler and editor configuration, then explicitly stopping and restoring that provider. Reloading a view alone cannot replace the inherited environment of a provider launched before this change.

## Shared permissions

The Handler forwards each provider permission request and its offered option IDs to every attached editor. The first valid selected option wins and reaches the provider once. Corresponding native permission UIs are withdrawn from all attachments. Provider-defined allow-once, allow-always, reject-once, and reject-always semantics remain provider-defined.

Closing an editor or clearing its callbacks is not a user rejection. If every editor disconnects, the provider keeps waiting. A later attachment receives the still-pending request. Explicit cancel, stop, provider failure, or generation replacement withdraws obsolete requests. Stale, malformed, superseded, or unoffered decisions cannot affect a replacement generation. There is no Agency human-deliberation timeout or automatic approval.

## Failure diagnostics

Permission option names retain provider text without a field-length cap. Titles and option IDs retain their existing bounds. Invalid Unicode and control characters remain rejected, and the existing 1 MiB whole-record capacity applies to offers and snapshots.

Agent failures retain their existing code and fixed message and may include an optional closed `diagnostic` object. `permission_request`, `acp_transport` and `provider_initialize` diagnostics retain a bounded machine `causeCode` or null. `provider_process` diagnostics additionally identify the event, exit code, signal, cumulative stderr byte count and `stderrTailBase64`. The tail is at most 2,048 raw bytes captured at the first failure, encoded as canonical base64; it can contain provider output and follows the existing private state access boundary. Raw exception messages and permission payloads are not copied into diagnostics. Cleanup and subsequent faults preserve the first failure, including when initialization rejects after a process observer has already failed.

Session providers and model-discovery workers drain stderr without a cumulative byte termination limit. Session failures retain only the bounded diagnostic tail, while actual process and stream errors retain their failure behavior. The serialized `limits.stderrBytes` field and historical `stderr_limit` diagnostic event remain readable for record compatibility; neither imposes a live stderr limit. Existing failures without diagnostics remain readable. Older strict readers reject failures containing the new field, so candidate Handlers and their clients must be upgraded together before using this revision across hosts.

After a session is established, a provider `session/update` that fails validation or names another session, and any unknown provider notification, is dropped instead of failing the agent. Each drop is logged as `provider_update_dropped` with the update kind, the reason and the first 512 characters of the update, at most 20 per agent. Before the session exists, such a frame still fails the start.

Configuration errors name the file and the failed check: a malformed or insecure `providers.json` or `backends.json`, an adapter or SDK at a version this build does not expect (both versions are named), or a missing adapter package.

## Saved sessions

The saved-session picker lists stopped agents from the index. Live and starting agents use the active picker. Native sessions that Agency did not start are not listed and cannot be imported.

Native IDs and logical IDs are separate namespaces; ACP uses `agency:<agent-uuid>`. Provider-native session files are neither deleted nor rewritten.

## Requests

`agy start`, `restore`, `stop`, `set`, `prompt` and `cancel` ask the Handler for a state and reply when that state is reached or has failed. Nothing about a request is stored; if a reply is lost, `agy agents` shows the current state. Agent IDs are the only target.

```text
agy start [--backend ID] [--agent UUID] [--cwd PATH] [--model ID] [--mode ID] [--json]
agy restore AGENT_UUID [--json]
agy stop AGENT_UUID [--json]
agy set AGENT_UUID SETTING VALUE [--json]
agy prompt AGENT_UUID [--submission-id UUID] [--json] < prompt.txt
agy cancel AGENT_UUID [--json]
agy agents [--json]
agy excerpt AGENT_UUID [--turns N] [--json]
agy transcript AGENT_UUID [--json]
agy models [--json]
agy permissions [--json]
agy permissions decide --input-json JSON [--json]
agy forget AGENT_UUID [--json]
agy log [--agent UUID] [--since ISO_TIME] [--limit N] [--json]
```

`start` makes a new agent with the given ID, or with a new ID when `--agent` is omitted, and replies when it is ready. Repeating it with the same ID returns the existing agent; a different backend or directory fails with `INVALID`. Concurrent starts of one ID share one launch. An agent is kept in the index once its first prompt is accepted, so an agent that was never prompted is gone after a Handler restart. `restore` makes a stopped agent live with the caller's environment. `prompt` reads the prompt from stdin and restores a stopped agent first. `set` changes `model`, `mode` or a provider option through the live provider, and the reply shows what the provider reports. `forget` deletes a stopped agent's index entry. `agents`, `excerpt`, `transcript`, `stop`, `forget` and `log` work without a running Handler; `start`, `restore`, `prompt` and `models` start it. `transcript` returns the conversation from the provider's session file, keeping each turn's line breaks and indentation (excerpts collapse them), keeping the newest turns that fit in 6 MiB and cutting each turn at 65,536 characters; `truncated` is true when older turns were left out.

Every reply uses the `agency-request/1` envelope. A failure carries `{ code, message }` with one of five codes, and the message is also printed on stderr:

| Code | Meaning | Exit |
|---|---|---|
| `NOT_FOUND` | The agent is not known on this host, or its session file is gone so it cannot be restored | 66 |
| `BUSY` | A turn or a setting change is running | 75 |
| `INVALID` | The request is malformed or conflicts with the agent | 64 |
| `UNAVAILABLE` | The Handler, backend or provider is unreachable, with the reason | 69 |
| `FAILED` | The provider refused or failed, with its message | 70 |

Every failure is also appended to the event log, which `agy log` reads. Remote hosts are reached through the laptop Handler (see Host controls).

## CLI and protocol boundaries

Every public `--input-json` flag accepts either inline JSON or `-` to read JSON from stdin. For example, `agy host enroll --input-json - --json < host.json` keeps the payload out of the process command line. Stdin must be noninteractive, contain valid UTF-8 JSON, and reach EOF within five seconds. Raw stdin is limited to 1 MiB; existing operation-specific schemas and limits still apply.

```text
agy status [--json]
agy doctor [--json]
agy acp
agy shutdown [--stop-agents [--require-idle]] [--json]
agy restart [--timeout SECONDS] [--json]
```

`agy help --json` lists the exact commands and flags. `agy models` lists each backend's models, read once per Handler through the provider's own listing call and kept in memory. Native provider initialization validates the selected model and settings.

The pickers read the local agent list (`agency/roster`), a local agent's preview (`agency/excerpt`) and the model choices (`agency/backends`) over the cached Agentic ACP connection to the Handler, and the editor looks agents up and stops them (`agency/stop`) the same way, so none of these starts an `agy` process. Restoring a stopped agent from the editor loads its session, which restores it in the Handler; a failed restore shows in the chat. A cached display row does not authorize an action. Remote rows come from the laptop Handler's memory (`agency/remotes`). The laptop Handler keeps one bridge open per enrolled host and waits on that host's change doorbell (`live-wait`, answered as soon as the host's live agents change or after 8 seconds), then reads its live agents (`live-read`); it also re-reads each host once a minute. Opening the bridge starts the host's Handler if it is not running, so an `agy shutdown` on a devbox is undone within seconds while the laptop Handler runs. An unreachable host shows "Offline since HH:MM" and is retried from 5 seconds, doubling up to every 5 minutes; a devbox on an older build shows "Update this devbox". A Handler older than the editor answers the new request with an error that names it and asks for `:AgencyReload`.

Status lazily starts or connects to one Handler. Doctor reads state without starting or cleaning up a Handler. Shutdown never starts one and ordinarily refuses active work; `--stop-agents` explicitly stops owned agents. A shutdown carries a command ID and the target Handler generation, so a retry joins the same shutdown and never stops a newer Handler.

`AgencyCancel` cancels the current turn while retaining the session. `AgencyStop` stops the selected session and verifies its owned-process cleanup. `agy shutdown` drains the Handler and reports success once the target Handler generation's process has exited; a Handler that refuses replies with its reason and keeps its services available. The shutdown shares one 15-second budget across the drain and discharge checks. Requests with the same command ID join one shutdown, so a retry after a lost reply joins it or, once the Handler has exited, reports success without contacting a newer Handler. An `agy shutdown` or `agy restart` from a build before A3 waits for a receipt the newer Handler no longer writes, so it reports `INCOMPLETE` even after that Handler exits; a restart's handoff still happens.

A timed-out shutdown keeps its command ID and refuses other shutdowns until it settles. It resumes services only if it was not accepted and the Handler is still ready.

SIGTERM and SIGINT instead begin one bounded termination attempt, including during startup. The Handler attempts service discharge and endpoint closure under a single 15-second budget, subject to Node event-loop scheduling. It exits 0 after successful discharge and closure, or 70 on failure or deadline expiry. Startup interruption exits 70. Repeated signals do not restart the budget. Failure diagnostics are best effort and do not delay exit. Exit 70 can leave owned processes or unresolved cleanup evidence; it does not certify cleanup and does not trigger automatic restoration or replay.

`agy acp` connects to the ready Handler's mode-0600 ACP socket inside its mode-0700 runtime directory. The endpoint owns no provider and emits only JSON-RPC on stdout. Initialization selects and starts no backend. Session load is live attachment, not implicit restoration. Authentication methods are not advertised. Client filesystem and terminal RPCs are not forwarded to an arbitrary editor; provider-owned tool execution is unaffected.

`agy session command` reads the remote Handler's in-memory record of a start or stop; it never retries one.

Control uses `agency-control/2`, and requests use `agency-request/1`. Exit codes are 0 for success, 64 for usage, 65 for invalid protocol, 69 for unavailable/stale targets, 70 for internal failure, and 75 for incomplete operations.

## Transport bounds and failures

Startup remains bounded to 30 seconds. ACP startup timeout diagnostics include the pending phase (`initialize`, `session/new`, `session/load`, or `configuration`), elapsed milliseconds since ACP initialization, and the number of validated load-time session updates received. Zero updates means no replay notification was received; a positive count means load-time updates began arriving, which may include metadata as well as history. This does not identify the exact native loading stage or establish that a longer deadline would succeed. No transcript content is stored in these fields.

Established-session ACP frames and queued writes have no byte quota. Before a `session/new` response confirms native identity, Agency buffers valid `session/update` notifications without publishing them or changing configuration. This startup buffer accepts at most 128 frames, 1 MiB per frame and 8 MiB total, counting wire bytes including each newline. All queued session IDs must match each other and the response before any notification is published. Agency applies the response configuration first, then processes buffered updates in order. Startup failure or close discards the unpublished buffer. Load-time replay uses its already known session identity and retains its existing behavior. The endpoint relays bytes with stream backpressure, and the Handler inspects routing and control fields while retaining serialized tool payloads for forwarding and replay. Write deadlines still detect stalled connections. The launch record sent to remote laptops keeps legacy frame and queued-write byte fields; transport ignores them. Stderr capture remains bounded to 8 KiB. Healthy prompt turns and human permission waits have no qualification-era total-turn deadline or cumulative assistant-output quota.

The Handler retains at most 16 MiB and 8,192 display events per live generation. Eviction removes an oldest prefix and exposes truncation; it does not terminate the turn or erase authoritative configuration. Display history is volatile across Handler/provider replacement. Native Agentic controls its own rendered buffers. Per-client queue overflow disconnects that connection rather than failing a healthy provider or unrelated agent.

Submission receipts remain available for the provider generation, including after display eviction. They retain IDs, digests, and completion metadata, not duplicated transcript bodies. Receipt count can grow until generation retirement. Malformed client input and stale identifiers affect that connection. Provider protocol failure affects its session and pending requests. Neither provider failure nor Handler loss automatically restores or replays interrupted requests.

## Processes and state

Each provider runs in its own process group and loads a parent-watch module, so it exits within seconds of the Handler exiting, including after a crash. Stopping an agent revalidates the exact group leader, boot, owner, group and session before each signal, and verifies afterwards that the group is gone; missing or replaced groups are not signalled. Provider helpers that leave the process group are outside Agency's ownership. This state is kept in memory; nothing is signalled from a file.

On disk, per host, under `${XDG_STATE_HOME:-$HOME/.local/state}/agency/hosts/<host-key>/`, Agency keeps the agent index (`agents/index/<agentId>.json`, written when an agent's first prompt is accepted), the event log (`events.jsonl`, rotated, with a clean-shutdown marker), host enrollment (`bureau/hosts`), the optional `catalog/providers.json` and `catalog/backends.json` overrides, and `handoff.json` while a restart hands agents over. Directories left by older builds (`agents/records`, `agents/commands`, `launches`, `shutdown`, catalog snapshots and probes, `retention`) stay on disk and are never read, except `agents/records`, which the first start migrates into the index once. The runtime sockets and the Handler record live under `/tmp` and are recreated at startup. A running Handler refreshes its record's times every minute so the system temporary-file cleaner does not delete it, restores the record if it disappears, and exits when another Handler has taken its socket. A new Handler restores a missing record within a minute, so if a start fails with "a Handler is serving handler.sock without a matching record", retry shortly. If the error persists, an older Handler without this check is still running, and stopping that `agy-handler` process lets the next command start a fresh one.

The Handler does not persist transcripts or environment values. Native providers keep their own session files, which Agency reads for titles, excerpts and restore but never rewrites. Old Bureau/orchestration workflow files remain available for manual inspection and cleanup.

## Verification

Ordinary real-provider smoke acceptance checks editor/ACP behavior and lifecycle: prompt delivery, cancellation/reuse, Stop/Restore continuity, and owned cleanup. A targeted native diagnostic declares its required protocol events and executable evidence separately. Report those outcomes independently; missing native capture leaves the diagnostic incomplete and does not replace observed lifecycle results. Preserve original failed cohorts and their original acceptance contracts.

Before a separately authorized paid diagnostic, preflight the observer against the actual launch shape, including direct, bundled and wrapper app-server invocations as applicable. Verify byte forwarding, callback/return behavior, backpressure and error paths without a paid provider. Bind evidence to the declared launcher and adapter, and record any nested-executable identity limit. A lifecycle smoke alone does not establish native event coverage.

Run `npm test` from `agency/` for seven workflow scenarios. These cover start/stop/restore, ACP prompting and replay, endpoint detach during active work, shared permission decisions, remote previews, approvals and entry through the laptop Handler, and refusal to signal a reused PID. Providers and the remote transport use local fixtures; no credentials or live SSH are used.

Run `bash test.sh` from the repository root for all retained repository workflows. It builds Agency once. `npm test` from `node-bin/` checks the installed provider against a fake app-server with overlapping prompts and checks model discovery's partial failure behavior. `bash test-nvim.sh` loads the real configuration and native Agentic classes, then checks the primary Agency new-session mapping, submission/detach and ordered rendering through tool, permission and completion events.

The Agency runner prints a private `run-*/result.json` path. Set `AGENCY_TEST_EVIDENCE_PARENT` to choose its parent. Owned process fixtures retain bounded teardown and verify physical absence; missing or unresolved worker cleanup fails the run. Roots and failure evidence remain on disk for inspection.

Exhaustive protocol/schema, historical receipt, singleton contention and injected failure matrices have been removed. Synthetic Linux assertion matrices have been removed. Real-provider acceptance and remote qualification require separate invocation and authorization.

## Local controls

Local agents are read and controlled with the request commands (`agy agents`, `agy excerpt`, `agy permissions`, `agy permissions decide`, `agy start`, `agy stop`, `agy restore`, `agy prompt`). Permission refs come from the owner snapshot and identify the exact Handler and provider generation.

Core readiness covers local ACP sessions and controls. Failed optional startup appears in status and doctor runtime diagnostics. Global commands read each configured session owner through the host client. Local watch is not available in this increment; use explicit list and inspect.

Permission offers, callbacks and decision receipts exist only in the owning Handler process. A valid decision claims the request before invoking its callback. Concurrent identical command IDs share one completion; conflicting reuse is rejected. Inspection can report `claimed` while the callback is pending. Success becomes `applied`, and a failed callback becomes `uncertain` without reopening the request. Other valid decisions return `withdrawn` until exact-session invalidation removes the offer metadata. Invalid options leave a pending request available.

Restart clears pending permissions and receipts. Old refs are stale, and inspection of an old command returns null unless the current owner has recorded a new refusal for that command. The retained `throughSeq` field is a process-local change counter that resets with each Handler generation. It is never a journal cursor. Reconnecting views refresh current state; neither clients nor the owner reload or resend old decisions.

## Host controls

Enroll a devbox with `agy host enroll --input-json '{"hostId":"HASH","hostname":"HOST"}'` and list enrollments with `agy host list`; the laptop Handler then keeps one bridge open per enrolled host.

New enrollment records contain those two fields at `<persistentRoot>/bureau/hosts/<hostId>.json`. Existing UUID-named records remain readable and return the same two-field view without rewriting their bytes. The retained `bureau/hosts` directory does not load Bureau settings or workflow state. Repeating the same enrollment is a no-op; a changed identity or a different hostname for an enrolled identity is refused.

The bridge protocol is `agency-bridge/2`, with hello, request, reply and cancellation frames only. A version-1 peer fails explicitly with `UNSUPPORTED_BRIDGE_PROTOCOL` before any operation is dispatched. Both endpoints require a coordinated upgrade and explicit Handler restart; there is no alternate legacy helper or automatic mutation retry. SSH remains noninteractive and uses the local authentication agent without forwarding its socket path to the destination. The SSH shell and `agy` must reserve stdout for the protocol and write diagnostics to stderr.

Remote work goes through the laptop Handler, not through CLI commands. The editor asks the laptop Handler over ACP: `agency/remotes` for each host's live agents, `agency/excerpt` with a `hostId` for a remote preview, `agency/approvals` for pending approvals on every host, `agency/decide` for a decision (routed by the permission's own host), and `agency/entry` to open a remote agent's editor. The laptop Handler sends these over the host's bridge: `live-read` and `live-wait` for agent lists, `live-request` for excerpts, approvals and decisions, and `entry-open` for entry. A host that is offline, still connecting, or on an older build fails these at once with its state ("host X is offline since HH:MM", "update this devbox"), and a failed transport says "host X is unreachable (CODE)"; a decision whose reply is lost shows "Outcome unknown", and repeating it cannot apply twice. The bridge to a host requires only `live-read` and `live-wait`, so a devbox one build behind still shows its agents.

Each live agent's row also reports `pendingApprovals` (permission requests awaiting a decision) and `editors` (attached editors), and a change to either wakes the laptop's per-host wait. When an agent nobody has open needs approval, on any enrolled host or on the laptop, the laptop Handler shows a macOS notification naming the agent and host when its pending count rises (after a laptop Handler restart, once per agent still waiting); open `:AgencyPermissions` to answer it. A new approval that follows a decision within about two seconds is not announced separately. Agents open in Neovim notify through the editor's attention hook instead, including for turns another editor or `agy` started.

`agy internal-runtime-entry` is the devbox side of entry: it asks its own Handler's bridge for the entry and attaches to the tmux session.

## Delegation

An Agency agent can hand work to a child agent on another machine with `agy delegate`. The child is an ordinary Agency agent on a pool box, so it appears in the agent picker and can be opened and steered like any other, and its answers come back to the parent as new messages.

```text
agy delegate start --input-json -     {"task": "...", "ref": "BRANCH_OR_SHA", "backendId"?: "...", "model"?: "..."}
agy delegate ask CHILD_UUID --input-json -     {"text": "..."}
agy delegate stop CHILD_UUID
agy delegate list
```

Only an Agency agent can use these commands. The command reads `AGENCY_AGENT_ID` from its environment and the Handler requires that ID to belong to a live agent on its own host, so a plain shell is refused with "agy delegate must run inside an Agency agent". The reply uses the same envelope as the other request commands, so the useful part is under `result`. `start` returns `{state: "starting", childId, box: null}` at once. Choosing a box, creating one if needed, and starting the child all happen afterwards in the background, and a failure in any of them reaches the parent as a `failed` message, described below. `ask` returns `{state: "accepted", childId}` once the child has taken the message, and `stop` returns `{state: "stopped", childId}`. `list` returns `{state: "children", children}` with one row per child of the caller, giving its ID, box, state (`starting`, the live activity, or `stopped`), a count of delivered and undelivered answers, its title, and `moved`. A child whose start is still in progress is listed too, with state `choosing`, `creating` or `starting`, the box name once one is known, and no answers. `stop` on such a child cancels it: no child is started, the box it was getting is released, and the parent receives no failure for it. `ask` on it fails with BUSY and "child <id> is still starting". A child can be asked a follow-up only while it is idle; an `ask` to a busy child fails with BUSY and the parent can try again later. `ask`, `stop` and `list` see only the caller's own children, so another agent's child ID is reported as not found.

### Pool boxes

Children run on pool boxes. A pool box is an enrolled devbox whose name is `<origin>-agency-<4 hex>`, for example `climate-agency-0a1f`. The laptop Handler creates them when it needs one and deletes them after a day without use, and a box created by hand with a matching name and enrolled like any other host joins the pool too. The Handler picks a box using the names from the remote listing, so if no names are available, and it created none of the enrolled boxes itself, it refuses with "pool names are unavailable; check pay remote list".

The prefix is the origin, which is the name of the host the parent runs on (`laptop` for the laptop, otherwise the devbox's name). For a start request the laptop Handler looks first for a free box whose prefix matches the origin, and otherwise takes any free box. A box is free when it is online, has no live agent, is not already reserved by another start, and every child it has recorded is stopped. If none qualifies, no child starts and the parent receives a failure answer, described below. A box runs one child at a time. A start that reaches a box that is already running one is refused with BUSY, and the Handler then tries the next free box. The refusing box keeps its recorded children, so `list`, `ask` and `stop` still find them, and its children are read again before it is next chosen.

When no box is free, the laptop Handler creates one. Its name is the parent's origin followed by `-agency-` and 4 random hex digits, redrawn if the name is already listed, already created by this Handler, or being created. The origin is sanitized the way `pay` does it: each run of characters outside letters, digits, `_` and `-` becomes `-`, leading and trailing `-` are trimmed, it is cut to 32 characters, and an origin left empty, or a parent whose host is unknown, becomes `agency`. The Handler runs `pay remote new <name> --repo mint:master --workspace pay-server --skip-confirm --no-open-code --notify-on-ready` with no terminal and a 30-minute limit, then `pay box map-ssh` once, whose failure is only kept as a reason in case the box never becomes reachable. It then checks every 10 seconds, for up to 10 minutes, until `pay remote list -a --raw` shows the box with a host and `agy status --json` over SSH on that host reports a ready Handler. It enrolls the box with that host ID and hostname, asks for a fresh remote listing so the box is named within seconds, and starts the child on it. Until the listing names the box, the Handler uses the name it created, so answers are labelled with it and the box can be chosen again and deleted. Several starts can create boxes at the same time, and each takes only its own box. If `pay` exits with an error or times out, the box is never listed with a host, or its Handler never becomes ready, the parent receives one `failed` message with the reason, which is the last 2,000 characters of `pay`'s output with terminal colour codes removed. Nothing retries a creation. Each start creates at most one box: if the box a start created refuses the child, with BUSY or any other error, the parent receives that refusal as the failure and no second box is created.

When `pay remote new` succeeded but the box never became ready, because it was never listed with a host or its Handler never reported ready within the 10 minutes, the box exists in the `pay` account but was never enrolled, so nothing would delete it later. The Handler deletes it at once with `pay remote delete <name> --skip-confirm`, never `--force`, and logs `pool_box_abandoned` with the name and the reason. The failure message then adds that the box was created but never became ready and was moved to the recycle bin, and that `pay remote recover <name>` restores it. If that delete fails, the event log records `pool_delete_failed` with `pay`'s message, and the failure message says the delete failed and the box is still in the `pay` account. When `pay remote new` itself exits with an error or times out, no box was created and nothing is deleted.

A creation in flight is not stopped when the Handler closes, because that would leave a half-made box. Instead, when the coordinator starts and once an hour after, it reads the remote listing and enrolls every box whose name matches the pool pattern, that has a host, that is not enrolled, and whose Handler reports ready. This recovers boxes whose creation a Handler restart cut short. Once enrolled they join the pool and are deleted like any other pool box. A Handler with no enrolled hosts skips this check.

The laptop Handler deletes a pool box with `pay remote delete <name> --skip-confirm`, never `--force`, so a deleted box goes to the recycle bin and `pay remote recover <name>` brings it back. It deletes a box only when the box's name matches the pool pattern, it is online, it has had no live agent for 24 hours as observed by this Handler, no start is using or reserving it, every child it has recorded is stopped and has had all its answers delivered, none of its child files is unreadable, and its children have been read successfully since it last came online, with no read in progress. The 24 hours count from when this Handler first saw the box without live agents, so a Handler restart only delays deletion. Time the box spends offline counts toward the 24 hours: the clock restarts only when this Handler sees a live agent on the box or starts a child on it, not when the box goes offline. The event log records `pool_box_unreadable` with the box name each time a box is found to have an unreadable child file after it had none. A box being deleted is never chosen. If `pay` fails, the event log records `pool_delete_failed` with `pay`'s message, the box can be chosen again, and the delete is tried again only after the box has been idle for another 24 hours. After a deletion, the remote listing no longer shows the box and the Handler unenrolls it as it does any deleted devbox.

When the box accepts a start, it finds a checkout whose `origin` remote matches the parent's repository. It searches `/pay/src` itself (the mint checkout on a devbox, where `pay-server` is a subdirectory), then `/pay/src/*`, `$HOME/stripe/*` and `$HOME/.dotfiles`, and compares remote URLs after removing the scheme, user, trailing slash and `.git`. In that checkout it runs `git fetch origin <ref>`. If the working tree has any changes, including untracked files, it runs `git stash push --include-untracked` with the message "agency child <id>", and it then runs `git checkout --detach FETCH_HEAD`. The child therefore starts on a detached head at the fetched commit, and nothing on the box is lost: stashed work stays in the stash under that label. The child's working directory is the same path within the repository that the parent was in, or the repository root if that path does not exist on the ref. A ref that is empty, starts with `-`, contains `..`, or uses characters outside letters, digits and `._/@^~{}-` is refused before git runs. The checkout is left as it is when the child stops, and the next child's start resets it. Because of that, `list` marks a stopped child `moved: true` when a newer child has since started on its box.

### Answers

Each time the child finishes a turn, the box records the turn's last message in the child's outbox. A turn's messages are the stretches of text between its tool calls, so the answer is the child's final reply and not its narration along the way, such as "I'll run the tests first". The outbox is a small file at `<persistentRoot>/children/<child-uuid>.json` on the box, and it also holds the parent link, the ref, and whether the child has stopped. The coordinator on the laptop reads each pool box's outbox whenever the box's roster changes, and delivers answers one at a time per parent, in order. Different parents are delivered independently.

Delivery submits a new message to the parent, but only while the parent is idle. The message starts with a label and a blank line, then the answer text: `[Agency child 1a2b3c4d · climate-agency-0001 · answer]`. The label has the first 8 characters of the child's ID, the box name, and the entry's state, which is `answer`, `failed` or `interrupted`. An answer with no text is sent as "(no text)". If the parent is busy, delivery fails with BUSY, the answer stays undelivered, and it is retried the next time the box or the parent's host changes. If the parent is not live, for example because it is stopped or its devbox is offline, the same thing happens and the answers wait until it is live again. If the parent no longer exists at all, because it was stopped before its first turn and so never indexed, its Handler answers that it is gone. The coordinator then gives up on the child's undelivered answers, marks them delivered, and stops the child, which lets its box be deleted. A delivered answer is marked in the outbox only after the parent has accepted it. The message carries an ID derived from the child and the entry, and the parent's Handler skips an ID it has already seen, so a delivery that is repeated after a lost reply does not show up twice.

The outbox is bounded. It keeps at most 20 undelivered answers, and when a 21st arrives the oldest undelivered one is dropped and counted. The next delivery to the parent says so in its label, for example `... · answer · 3 earlier answers were dropped]`. It keeps only the last 3 delivered answers. An answer longer than 65536 characters is cut there and ends with "(answer cut at 65536 characters)". Once a child has stopped and every answer has been delivered, its outbox file is removed.

### Failures a parent can receive

A child's failures reach the parent as answers whose label state is `failed` or `interrupted`, so a parent never has to poll. There are three kinds.

- A start that could not be placed or accepted. This covers a box that could not be created, pool names being unavailable, and a box that refused or did not answer the request. `start` still returns `starting` with `box: null`, and the reason arrives as a `failed` message. A creation failure is sent as soon as it happens, which can be many minutes after the start. The coordinator holds these only in laptop memory until they are delivered.
- A start that failed on the box after it accepted. Fetching the ref, a dirty checkout that cannot be stashed, a missing checkout, a failed launch, or a failed first prompt each produce a `failed` answer with the git or launch error, and the child is stopped. If local changes were stashed first, the message adds that they were saved as "agency child <id>".
- A turn that did not complete. A child turn that failed is recorded as `failed` with its failure code. A turn that was open when the child's Handler closed or restarted is recorded as `interrupted` with no text. If the box's Handler restarts before a child has produced anything, the child is stopped with a `failed` answer saying so.

### Limits and what survives restarts

A child is stopped by `agy delegate stop`, or automatically one hour after its last activity. The hourly check runs once a minute on the laptop and stops a child only while it is idle and no editor has it open, so a child someone is looking at is left alone. Children cannot start children. The Handler records each child's depth in its outbox and refuses `start` from a child with "children cannot start children (depth limit 1)".

A devbox parent can delegate too, but only while the devbox is connected to the laptop. The devbox sends its `agy delegate` request up the bridge it shares with the laptop, and without that connection it fails with "this devbox is not connected to the laptop". The laptop accepts such a request only when the parent's host in the request is the host that sent it, so a devbox can delegate only for its own agents. The Handler decides that it is the laptop by having enrolled hosts, so a laptop Handler with none treats itself as a devbox and cannot create the first pool box. Enroll the first box with `devbox` or by hand. For the same reason, a devbox with enrolled hosts would coordinate its own children instead of asking the laptop.

Each fact is kept where it belongs. The child's outbox lives on the box, so it survives a restart of the box's Handler. On start the box's Handler stops any child that was running when it went down, after recording `interrupted` for an open turn, and keeps the answers it already had. The parent link in an outbox is how a restarted laptop rebuilds its view: it reads every pool box again, and undelivered answers are delivered as parents become idle. What a laptop restart loses is the transient state: start failures not yet delivered, a box reservation in progress, the idle clocks used for deletion, and any child whose start had not reached a box. That child is not shown by `list` and produces no message. A box whose creation was in progress is enrolled by the recovery check described above and becomes an ordinary free pool box.