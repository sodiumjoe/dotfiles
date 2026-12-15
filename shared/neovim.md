## Neovim Architecture

Entry point: `home/.config/nvim/init.lua`. Bootstraps lazy.nvim with interleaved loading:

1. `sodium.config.options`, `sodium.config.diagnostics` — before plugins
2. `lazy.setup({ import = "sodium.plugins" })` — plugin specs
3. `sodium.config.autocmds`, `sodium.config.keymaps` — after plugins
4. `sodium.config.stripe` — conditional, only in stripe repos

**Config modules** (`home/.config/nvim/lua/sodium/config/`): `options`, `keymaps`, `autocmds`, `diagnostics`, `colorscheme`, `stripe`

**Plugin specs** (`home/.config/nvim/lua/sodium/plugins/`): one file per feature category, each returns a lazy.nvim spec table or array of tables. Lazy.nvim auto-imports the directory.

**Grouped plugins**: subdirectory with `init.lua` that requires and returns individual specs (see `plugins/lsp/`).

**Extracted modules** (pure functions, testable independently):
- `home/.config/nvim/lua/sodium/markdown.lua` — markdown list prefix parsing (`get_list_prefix`, `has_text_after_prefix`)
- `home/.config/nvim/lua/sodium/agentic_utils.lua` — task parsing, slugify, state cycle tables
- `home/.config/nvim/lua/sodium/utils.lua` — keymaps, augroups, path checks, etc.

**Lockfile**: `home/.config/nvim/lazy-lock.json`

## Agency Layout

Agency uses the plugin's `stacked` widget position (`plugins/agentic.lua`), which puts the chat above the input at full width. The screen has three states, and `sodium/agency/screen.lua` derives them from the live windows in the current tab instead of storing them. In Conversation, the widget is visible and the tab has no other split. In Split, the widget is visible and a document window sits above it at 50% of the editor height, held there with `winfixheight`. In Document, the widget is hidden while its session keeps running.

`<leader>ac` cycles Conversation, then Split, then Document, then back to Conversation. Going from Document to Conversation shows the widget again and closes every non-widget split in the tab, including quickfix, terminal, diff and user splits, so use it when nothing else in the tab needs to stay open. When the tab has no session, `<leader>ac` attaches or creates one as before. New sessions keep the current state, and adding context from Document shows the widget again, which puts the tab in Split. After the editor is resized, for example when switching or unplugging a monitor, and on `<leader>a=`, the layout is reset: the input goes back to its configured height (a quarter of the screen) and, in Split, the document to 50%. A tab that was resized while another tab was current is reset when it is entered.

`screen.lua` also owns the document window. Opening a file from the chat with `gf` or `<CR>`, confirming a Snacks picker jump, confirm or edit action, choosing from the project and task pickers, the diff and review flows, and `nvim-open --editor` all go through it, so files open in the document window and never replace the chat. If no document window exists, it creates one above the widget, at 50% when the widget is visible.

Annotations (`sodium/annotations.lua`) are in-memory notes on line ranges, shown under the range as a yellow bordered box of virtual lines, with an icon in the gutter beside the note, and lost on restart. `<leader>cc` adds or edits one on the current line or the visual selection, `<leader>cn` and `<leader>cp` jump between them, `<leader>cd` deletes the one under the cursor, and `<leader>cl` lists them in a Snacks picker that previews each range and jumps to it in the document window. `<leader>ai` sends them all to the current session with the prompt "Address each captured annotation.". When the Handler accepts the prompt, the sent annotations that have not changed since are cleared, and the layout switches from Split or Document to Conversation if the tab and session are still the ones in use when it was sent. Sending from Split switches to Conversation by closing the other splits in the tab, like `<leader>ac` from Document, including review diff windows. On rejection, the annotations and the layout stay and the error is reported. The chat shows the sent annotations under the prompt as one line each, with the file, lines and the first line of the note. When a file is reloaded from disk (autoread or `:checktime`), each annotation moves to the nearest exact copy of the lines it was made on. If they are gone, it is marked stale, and sending it quotes the original lines with a warning. `:e!` drops a buffer's annotations.

Long chats lose their oldest content, cut at a prompt or at the start of a finished tool call, when the session goes idle, after each replay batch on reattach or restore, and during a run shortly after a tool call finishes. A cut during a run never reaches a tool call that is still running or waiting for permission, or a thinking block in progress. The session's first prompt stays pinned at the top, and the line after it shows the marker `󰁝 Earlier conversation hidden · <CR> to read the transcript`. The first trim that would cut asks the Handler for that prompt with `agency/first-prompt`, which reads it from the head of the session file, and waits for the answer, so the pin is the session's real first prompt even when a replay after a Handler restart begins at a later one. If the request fails, for example on an older Handler that lacks `agency/first-prompt`, the first prompt in the buffer is pinned instead. When there is no first prompt to pin, because the Handler found none, the prompt is too long, or the fallback runs after a reattach with truncated history, the marker is on line 1. Sessions already open when `:AgencyReload` loads this code trim on idle and after replay, but not during a run, until they are reattached. On a Handler with `agency/first-prompt`, such sessions get the Handler's pin. On an older Handler, they trim without a pin until they are reattached. `<CR>` on the marker, or `:AgencyTranscript`, fetches the full conversation from the Handler and shows it as a read-only markdown buffer named `agency://transcript/<agentId>` in the document window, replacing whatever that window held. Each open fetches again, and an older Handler that lacks `agency/transcript` reports that `:AgencyReload` is needed.

The editor reports to the Handler which sessions it has focused (`sodium/agency/focus.lua`: chat shown in the current tab, terminal focus, and in tmux the attached client), so the Handler can show a macOS permission dialog for a request nobody is looking at. Permission options use one order, in `sodium/agency/permissions.lua`, that matches the dialog's buttons, and Neovim's own notification is skipped while the Handler shows dialogs.

## Testing

Runner: `./test-nvim.sh` (plenary.nvim busted harness, headless). Run a single file with `./test-nvim.sh tests/neovim/agency_stream_spec.lua`. Install plugins with `:Lazy sync` before running tests. The runner loads the real configuration with plugin installation and update checks disabled, and fails if configured plugins are missing. Runtime state and caches use temporary directories.

The retained tests cover the primary Agency new-session mapping, submission and detach, ordered streaming bursts, tool and permission boundaries, completion, and a reader who scrolls away from the response. They use the fork's native session manager and widget with a controlled ACP transport. The Agency specs also cover reload, rebind, restore, stop, the pickers and thinking folds. Helper functions, plugin declarations, configuration values and unrelated editor features do not have dedicated tests.

Agency depends on extension points in the sodiumjoe/agentic.nvim fork, branch `sodium`. The plugin spec uses `sodiumjoe/agentic.nvim` on branch `sodium`, pinned in `lazy-lock.json`, and `AGENTIC_NVIM_DIR` points the tests and the editor at a local fork checkout for development. Agency's client, `sodium.agency.client` in `home/.config/nvim/lua/sodium/agency/client.lua`, is a subclass of the plugin's `ACPClient` (ADR 0005), installed through `require("agentic.config").acp_providers.agency.client_class`. The installed class is a proxy that resolves the implementation at call time, so `:AgencyReload` takes effect without restarting the editor. Each attachment has one native session manager, which owns its widget and is keyed by its `session_key` rather than by tab page, so any tab can show it. Attaching sends the native `load` request, and creating a session sends `new` with Agency's start spec in its metadata. When a binding has died, for example after a Handler restart, Agency reattaches the same session into a fresh manager. The roster and model choices come from the Handler, and discovery is explicit. See `agency/README.md` at the repository root for commands, restore behavior and limits.

The tests need the fork checkout, not the plugin copy that lazy.nvim installs. To run them against it, set `AGENTIC_NVIM_DIR`, for example `AGENTIC_NVIM_DIR=~/home/agentic.nvim/.worktrees/sodium ./test-nvim.sh tests/neovim/agency_stream_spec.lua`.

For editor changes, exercise an existing workflow case when the behavior affects these paths. Interactive UI and external provider behavior require separate manual verification. Avoid adding tests for declarations or implementation details.

Plenary workers load installed plugin paths through `minimal_init.lua`. Insert-mode `feedkeys` is unreliable in headless tests; invoke mapping callbacks directly when needed. Destroy test sessions and scratch buffers after each case to prevent editor state from leaking between cases.