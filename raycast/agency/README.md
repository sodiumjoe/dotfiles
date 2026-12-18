# Agency

A local Raycast extension with one command, Agency Sessions. It lists every live Agency session on the laptop and on each devbox, shows what each one is doing, and switches to the one you pick: the laptop tmux pane, or the laptop pane for the devbox and then the devbox pane, with the session shown in that pane's Neovim. It works from anywhere, including other apps and devbox panes, because Raycast runs on the laptop where the tmux server and the ssh control connections are.

## The list

Rows are ordered by when each session was last focused, most recent first. A session that is focused right now counts as focused now. The order is fixed when the list opens. While it stays open, the list refreshes every 2 seconds and updates icons, times and the detail pane without moving rows. New sessions are added at the end, and sessions that end are marked ended instead of removed.

If the first row was focused within the last 5 seconds, which is what happens when you open the list from that session's pane, the selection starts on the second row. Otherwise it starts on the first.

Each row shows:

- A state icon: an orange exclamation mark for needs approval, a blue hourglass for working (including starting and stopping), a green check for waiting for input, and a grey circle for ended.
- A grey "not open" mark when the session can't be switched to, because no Neovim pane has it open. Its tooltip says whether it is open in a Neovim that can't be reached, such as one outside tmux, or in no editor at all.
- The time since the session was last focused, or since it started if it has never been focused.
- The session's project, when it has one, as a tag before the host tag. It is searchable.
- The host as a tag in the right-hand column. `laptop` is uncoloured, and each devbox gets its own stable colour, so hosts can be told apart at a glance.

The detail pane is hidden by default, so titles get the full width. Cmd+D shows or hides it, and Raycast remembers the choice. It shows the pending approval requests, the last two turns of the conversation, and the state, host, project ("None" when unset), pane, model, mode, directory and times. Devboxes that can't be reached are listed after the sessions, with the reason in their detail pane.

## Switching

Enter is offered only on sessions without the "not open" mark that haven't ended. It runs `agy switch <agent> --json`. On success it brings Ghostty to the front with `open -a Ghostty` and closes Raycast, so the next open starts with a fresh order and selection. If the switch worked but the session couldn't be shown in Neovim, a toast says `Switched, but could not show the session`. On failure, a toast shows the same message `<leader>aj` would show, and the window stays open. If `agy` is too old to have `agy switch`, the toast says `Update Agency (agy switch failed)`.

## How it talks to Agency

While the list is open, the command runs one `agy acp` process from `~/bin/agy` and makes requests over it: `agency/roster` and `agency/remotes` for the rows, `agency/approvals` for approval requests when the list opens and whenever a session's approval count changes, and `agency/excerpt` for the selected session. The process is closed when the command closes. If the Handler isn't running, or `agy acp` exits while the list is open, the list shows `Agency Handler is not running` and stops refreshing.

## Setup

1. Run `npm ci` in this directory.
2. Run `npm run dev` once to register the extension with Raycast, or use Raycast's Import Extension command on this directory.
3. Bind a hotkey to Agency Sessions in Raycast Settings → Extensions.

esbuild's native binary is blocked by Santa, so `package.json` overrides `esbuild` with `esbuild-wasm`. Raycast's build tools bundle with esbuild, and the WebAssembly build works the same way, only more slowly.

## Development

- `npm test` runs the unit tests.
- `npm run typecheck` runs `tsc`.
- `npm run build` builds into `dist/`.

## Manual checks

These need Raycast installed:

- Opening the list from a session's pane selects the second row, and opening it from another app after a while selects the first.
- Enter on a laptop session and on a devbox session switches tmux to its pane, shows the session in that Neovim and brings Ghostty forward.
- Enter on a session that ended since the last refresh, within 2 seconds of ending it, shows `Session not found` and keeps the window.
- A session waiting for approval shows the request in the detail pane.
- The "not open" mark and the host tags are readable.
- The `Switched, but could not show the session` toast is visible after Raycast closes.
- Stopping the Handler while the list is open shows `Agency Handler is not running`, and no `agy acp` process is left after closing Raycast.