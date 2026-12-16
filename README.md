This is my dotfiles repo. There are many like it but this one is mine.

## Install

```bash
xcode-select --install
cd ~
git clone --recursive https://github.com/sodiumjoe/dotfiles.git .dotfiles
cd .dotfiles
./bootstrap.sh
```

`bootstrap.sh` prompts for the environment on first run, or takes it as a flag for non-interactive use (`./bootstrap.sh --env=devbox`). It stages prospective generated configs and checks every deployment destination before publishing the configs, reconciling symlinks, and writing `~/.dotfiles-env`. A failed preflight leaves the existing environment identity, canonical generated files, and live links unchanged. Bootstrap then installs the pinned npm tools in `node-bin/`. If `~/.npm/_cacache` is a symlink to a missing directory, which some other tools leave behind, and `npm_config_cache` is not set, bootstrap points npm at `~/.cache/npm-dotfiles` instead and says so.

Bootstrap then installs Agency's build dependencies in every environment, builds it with the Node version in `.node-version`, checks its default backend, and runs `agy status --json` to start or reuse the devbox's local Handler. The pinned runtime must already exist under `${NODENV_ROOT:-$HOME/.nodenv}/versions/<version>/`; install it with `nodenv install "$(cat .node-version)"` if missing. Agency setup failures produce a warning and leave the completed dotfile setup in place. Fix the reported error and rerun `./bootstrap.sh --env=<env>` from the repository. Agency derives its standard Codex configuration at runtime from the deployed `acp-codex` wrapper, pinned ACP adapter, and Codex configuration; no provider profile file or prior bootstrap step is required by the runtime. An optional private `catalog/providers.json` overrides that default, including explicit empty or disabled configurations. Existing profiles, backend defaults, and Codex settings are preserved. Bootstrap checks that the default backend has an enabled provider and compatible installed files before starting the Handler. Invalid overrides are reported without replacement or fallback. Backend-native login remains separate; see `agency/README.md`.

The laptop's `remote` and `remotes` commands automatically enroll the selected devbox with Agency in the background. They run remote `agy status --json` with a 30-second deadline, then save only its SSH hostname and host ID locally. Both hosts need `agy` on the noninteractive SSH session's PATH. Successful enrollment is quiet and repeated connections are a no-op. Enrollment failures warn without delaying or blocking terminal attachment; identity conflicts preserve the existing record. Enrollment persists after disconnect, so the Agency session switcher can list the sessions of previously visited devboxes while they are running.

Post-install:
- `brew-sync` to install Homebrew packages
- `./macos` to apply macOS defaults
- FileVault, caps-lock-to-ctrl, generate SSH keys, [rustup](https://www.rustup.rs/)

## Deployed-home model

- Template inputs remain outside `home/`.
- `home/` contains deployed content and ignored generated outputs.
- Bootstrap creates real directories and relative file links.
- `.agents/skills` is canonical; Claude aliases individual skills; Codex reads `.agents/skills` directly.
- Runtime roots remain outside the repository.
- Legacy ignored runtime state is not migrated.

## Environment Management

The repo serves three environments via `DOTFILES_ENV`:

| Value    | Machine      | OS    |
|----------|--------------|-------|
| `work`   | Work laptop  | macOS |
| `devbox` | Work devbox  | Linux |
| `home`   | Home laptop  | macOS |

**Identity:** `~/.dotfiles-env` declares `DOTFILES_ENV`. Created by `bootstrap.sh` on first run, or non-interactively via `./bootstrap.sh --env=devbox`. Exported by `zshenv`, defaulting to `home` if the file is missing.

Bootstrap deliberately ignores the ambient `$DOTFILES_ENV`, since `zshenv` always exports it. Trusting the variable would make the prompt unreachable and would silently re-commit a stale value whenever you delete `~/.dotfiles-env` in order to re-select.

**To switch environments:** `./bootstrap.sh --env=<name>` followed by `dotfiles-generate --reset`, then restart your shell. Bootstrap regenerates and applies the Claude settings for the new environment; the `--reset` is what rewrites the mutable Codex config.

### Migrating an existing machine

A machine on pre-multi-env master has `claude/settings.json`, `codex/config.toml`, and `Brewfile` as tracked files, almost certainly with local runtime modifications. A plain `git pull` refuses to proceed over those (harmless, but stuck). The migration script handles backup, reset, pull, and re-bootstrap — but it lives in the very commits being pulled, so fetch it from origin first:

```bash
cd ~/.dotfiles
echo "DOTFILES_ENV=work" > ~/.dotfiles-env   # or devbox — BEFORE pulling, see below
git fetch origin
git show origin/master:home/bin/migrate-multi-env > /tmp/migrate && bash /tmp/migrate
```

Write `~/.dotfiles-env` first because the new `zshenv` defaults `DOTFILES_ENV` to `home` when the file is missing: any shell opened between pull and bootstrap on a work machine would otherwise silently load home config (no Stripe shellinit, no work aliases). Run the script from a downloaded copy, not piped into bash — it may prompt, and a piped script's stdin is the script itself.

The script backs up dirty tracked configs from both the legacy `claude/` and `codex/` paths and the current `home/.claude/` and `home/.codex/` paths, including staged changes, before resetting those files and pulling. After migration, it prints diff commands comparing the backups with the canonical generated outputs under `home/`. Run those commands: accumulated runtime permissions in the old `settings.json` must be promoted into `claude/settings.base.json` or `claude/settings.work.json` manually.

**Devbox provisioning must be updated**: the new bootstrap deliberately ignores an ambient `DOTFILES_ENV` variable, so `DOTFILES_ENV=devbox ./bootstrap.sh` (the old contract) now fails at the interactive prompt when non-interactive. Update `.devbox-init` to call `./bootstrap.sh --env=devbox`. Bootstrap also now hard-requires `jq` (it refuses to write settings without it rather than silently dropping every overlay) — confirm the devbox image provides it.

### Config Generation

`home/bin/dotfiles-generate` produces config files from base + environment overlays. All per-environment decisions live in one table at the top of the script (which settings overlay, which Brewfile overlay, whether codex applies); nothing further down branches on `DOTFILES_ENV`.

Static files (always regenerated -- tools never modify them):
- `Brewfile.base` + `Brewfile.$DOTFILES_ENV` -> `Brewfile` (skipped on devbox, which declares no Brewfile, and on Linux, which has no Homebrew -- separate conditions)
- `shared/*.md` + overlay -> `home/.claude/CLAUDE.md`, `home/.codex/AGENTS.md`

Applied files (always regenerated, then merged into a live ordinary file):
- `claude/settings.base.json` + `claude/settings.work|home.json` -> `home/.claude/settings.json` (merged via `claude/settings-merge.jq`), applied to `~/.claude/settings.json` in every environment

Mutable files (generated once on first bootstrap, then hands-off -- tools modify them at runtime):
- `codex/config.base.toml` -> `home/.codex/config.toml`

`~/.claude/settings.json` is not a symlink. The Stripe `claude` wrapper rewrites it on every run: it sorts the keys, sets its own keys (`model`, `effortLevel`, `enabledMcpjsonServers`, its plugins and marketplaces), and replaces the file, which would break a symlink. Agency also refuses to fingerprint a symlinked provider configuration file, so a symlink there stops new Claude sessions from starting. Instead, `dotfiles-reconcile` applies `home/.claude/settings.json` to the live file with jq's `*` rule: objects merge key by key, values and lists from source replace the live ones, and keys only the live file has are kept. Source therefore wins for every key it declares, and keys it does not declare belong to the wrapper, the model picker and `/config`. Leave a setting out of source if you do not care about its value. The apply writes the file with a single rename, and only when the merged result differs from the live file, so an unchanged file keeps its identity. A live symlink into the repository is replaced by an ordinary file, and live JSON that does not parse stops reconciliation.

`settings-merge.jq` is a generic recursive merge: objects merge key-by-key, arrays concatenate (base first), scalars take the overlay's value. Adding a new array-valued key to the settings needs no change to the filter. Note that arrays concatenating means an overlay can only add hooks and permissions, never remove one the base declares.

Use `dotfiles-generate --reset` to force-regenerate the mutable Codex config, and `--out DIR` to generate into a scratch directory without touching the working tree. Scratch output includes `Brewfile` on macOS; bootstrap publishes it at the repository root, never into the deployed home tree.

Generation fails loudly rather than degrading: a missing `jq` or a missing overlay aborts, because writing base-only settings would silently drop every work permission, MCP server, and plugin.

### Config Drift

`home/bin/dotfiles-diff` shows what tools have changed in live configs vs. what the source files would generate. It works by running `dotfiles-generate --out` into a temp directory, so drift detection stays consistent with generation by construction. Exit codes are `0` no drift, `1` drift, `2` could not check.

For Claude settings it compares `~/.claude/settings.json` with the result of applying the sources to it. Differences the next `dotfiles-reconcile` would correct count as drift. Keys that only the live file has are listed separately for promotion and do not count, because the wrapper writes its own keys on every run.

Codex rewrites `last_updated` and `last_revision` in its marketplace block on every refresh; those keys are stripped from both sides before diffing, and should never be committed to `config.base.toml`.

The workflow for promoting runtime changes back to source:

1. Run `dotfiles-diff` to see what changed
2. Edit the appropriate source file (base or overlay)
3. Run `dotfiles-generate --reset`

Codex and Karabiner-Elements save their configs by replacing the file, which turns the deployed symlink into an ordinary file. `dotfiles-reconcile` adopts those two paths instead of refusing: when `~/.codex/config.toml` or `~/.config/karabiner/karabiner.json` is an ordinary file, it copies any changed contents into the repository copy, reports the adoption, and relinks the path. Review adopted changes with `git diff` or `dotfiles-diff` and promote them as above. Every other ordinary file at a managed path is still a conflict that stops reconciliation. Links are replaced with a single rename, so a tool watching its config never sees the file disappear. A link in a managed directory whose target was inside `home/` and no longer exists is removed; links pointing elsewhere are left alone.

### Post-merge Hook

The repository sets its own `core.hooksPath=hooks`, because Stripe's global `core.hooksPath=/etc/stripe/git_hooks` would otherwise replace it, and Stripe's `post-merge` does not pass through to a repository's own hook. `hooks/stripe-hook`, linked as `commit-msg`, `post-checkout`, `post-rewrite`, `pre-commit` and `pre-push`, runs Stripe's hook of the same name, so the PII scan and Stripe's other checks still run. `hooks/post-merge` runs Stripe's `post-merge` first, then regenerates static files after `git pull` when sources changed, runs `dotfiles-reconcile` when files under `home/` were added, deleted or renamed, and runs `dotfiles-diff --quiet` to warn about drift in mutable files. Reconcile creates links for new files and prunes links whose source was deleted, so a merge that adds or removes a Neovim module takes effect without a manual relink. Git does not run `post-merge` for rebases at all, so `git pull --rebase` skips it; run `dotfiles-generate` by hand after one.

### Conditional Symlinks

Claude settings are applied as the ordinary file `~/.claude/settings.json` in every environment. Codex instructions, Codex config, and work-cli are only symlinked when `DOTFILES_ENV` is `work` or `devbox`. Skills are deployed under `~/.agents/skills` in every environment, with individual Claude aliases under `~/.claude/skills`. Codex reads the shared skill directory directly.

### Runtime Config

`home/.config/zsh/.zshrc` sources `work.zsh` or `home.zsh` from the same directory based on `$DOTFILES_ENV`. Neovim does not read `$DOTFILES_ENV`: its only ACP provider is Agency, whose default backend is Claude Opus whenever Claude is enabled.

### Package Sync

Three lockfiles, one rule: commit them, so every environment resolves to the same versions.

- Vim plugins: `lazy-lock.json` (commit after `:Lazy update`, restore with `:Lazy restore`)
- npm tools: `node-bin/package-lock.json` (installed by `bootstrap.sh` via `npm ci`, updated by `upgrade --npm`)
- Homebrew: `brew-sync` (installs missing packages via `brew bundle --no-upgrade`; intentional upgrades via `home/bin/upgrade`)

`node-bin/` holds pinned npm tool binaries -- ACP providers, language servers, formatters. It is the right home for anything that has to exist on both macOS and Linux, because the Brewfile is skipped entirely on devbox. Both ACP providers (`claude-agent-acp`, `codex-acp`) live here for exactly that reason; do not add them to a Brewfile, where work and devbox would end up on different implementations.

`node-bin/bin` is generated from direct dependencies only by `npm run sync-bins --prefix node-bin`. Use that directory on `PATH`, not `node-bin/node_modules/.bin`, because npm exposes transitive dependency binaries there.

### Testing

Run `bash test.sh` for the routine workflow suite. It builds Agency once and runs deployment, work-cli, Agency, packaged-provider, shell enrollment, Neovim and tmux tests. It requires the Node version in `.node-version` (uses that nodenv installation when needed), Python 3, jq, Git, zsh, tmux, Neovim, installed Neovim plugins, and the existing Agency/node-bin dependencies. Missing dependencies fail the run. It prints elapsed time and the directory containing per-suite logs.

Coverage concentrates on bootstrap and config regeneration, preservation of existing files and Markdown, work creation/completion/archive, review stash recovery, agent start/prompt/cancel/stop/restore, permission arbitration, remote routing, editor streaming and Hop selection/cancellation. External providers and SSH are replaced with local fixtures. Tests use temporary deployment trees and private tmux servers; they do not install packages or change live configuration.

Helper/schema matrices, configuration and keymap inventories, legacy migrations, exhaustive race permutations and tests of test infrastructure have been removed. The suite deliberately trades those guarantees for a small set of everyday workflows. `bash test-env.sh`, `npm --prefix work-cli test`, `npm --prefix agency test`, `npm --prefix node-bin test` and `bash test-nvim.sh` remain available for targeted work.

## Agent Instruction Architecture

Both Claude Code and Codex CLI receive instructions generated from a shared base with agent-specific overlays:

```
shared/base-instructions.md  --+
shared/work-tracking.md      --+--> home/.claude/CLAUDE.md  (+ shared/neovim.md + claude-overlay.md)
                               |
                                `--> home/.codex/AGENTS.md   (+ codex-overlay.md)
```

`shared/neovim.md` is included only in `home/.claude/CLAUDE.md` (not AGENTS.md). AGENTS.md is generated only for `work` and `devbox` environments.

`dotfiles-generate` concatenates these on every run. The generated files are gitignored -- edit the source files in `shared/` or the overlay files, never the generated output.

`shared/` contains agent-agnostic content: communication style, code conventions, work tracking. The overlay files contain agent-specific tool references and skill invocation syntax.

## Skills

Skills live in `home/.agents/skills/` and deploy to `~/.agents/skills/`. Claude aliases each skill through `home/.claude/skills/`; Codex uses `~/.agents/skills/` directly. Each skill is a directory containing `SKILL.md` (with optional supporting files and scripts).

## External Integrations

### work-cli

Location: `~/.dotfiles/work-cli/`; binary at `work-cli/bin/work`, symlinked to `~/bin/work`. Also referenced by `.claude/settings.local.json` (permission allowlist) and `home/.config/nvim/lua/sodium/plugins/agentic.lua` (work_bin variable).

Work vault: `~/stripe/work/` (configured in `home/.config/work/config.json`).

Neovim keybindings: `<leader>ap` (pick project file), `<leader>aP` (create project), `<leader>at` (add task), `<leader>st` (task state picker for the current project) and `<leader>sT` (task state picker across all projects).

Code review workflow:
- `work review enter-pr <n>` -- check out PR n for review and write session state under `.review/`
- `work review submit <EVENT> [body]` -- submit a PR review and exit the session
- `work review exit` -- restore the previous branch/stash and remove review session state

PR review recovery state lives in `.review/session.json`, which is written before checkout or stash mutation. `work review exit` is session-driven and idempotent; rerun it to recover branch/stash state after an interrupted review.

### Claude and Codex

- `home/.claude/CLAUDE.md` -- generated (do not edit directly)
- `home/.claude/settings.json` -- generated desired settings (permissions, hooks, MCP servers), applied to the ordinary file `~/.claude/settings.json` in every environment
- `claude/settings-merge.jq` -- jq filter for merging base + overlay settings
- `home/.claude/agents/` -- plan-reviewer, code-reviewer (Claude-only)
- `home/.claude/commands/` -- note, name, archive-plans, etc. (Claude-only)
- `home/.claude/hooks/` -- notify-on-idle.sh, session-project.sh
- `home/.codex/AGENTS.md` -- generated (do not edit directly)
- `home/.codex/config.toml` -> `~/.codex/config.toml` (model, sandbox, MCP)
- `claude/` and `codex/` -- template inputs for generated settings and config
- Project-specific overrides in `.claude/settings.local.json`

### devbox

Devbox initialization clones this repo and runs `bootstrap.sh`, which sets up everything: work-cli symlink, skills, agents, commands, hooks, generated instruction files. `remotes` and `remote` use `_devbox_sync_loop` in `home/.config/zsh/work_sync.zsh` to sync only `.md` files in `~/stripe/work/` bidirectionally via Unison in the background. Each cycle selects Markdown paths from both replicas, including nested notes and deletions, then waits 5 seconds before scanning again. Other files remain where they are and are not synchronized or removed. Connections wait for the setup checks, then attach tmux without waiting for the initial scan or transfer. Remote notes can be stale or absent until that sync finishes. On disconnect, the tracked worker finishes any active transfer, performs one final Markdown sync in the background, and exits. The prompt returns without waiting, so the last edits can still be syncing afterward. Reconnecting stops the previous worker and waits for its transfer to exit before starting another. Sync diagnostics are retained in `/tmp/unison-sync-HOST.log`.

## Update

- `zimfw update` / `zimfw upgrade`
- `brew-sync` (incremental) or `home/bin/upgrade` (full upgrade)
- `vivid generate sodium`
- `fast-theme home/.config/zsh/sodium`

### Devbox tool pins

Devboxes install their command-line tools from `~/stripe/dotfiles/setup.sh` (the `dotfiles/moon` repository), which pins each tool's version, download URL and SHA-256 per architecture. `home/bin/upgrade <formula>` upgrades the Homebrew formula on the laptop and then runs `home/bin/upgrade-devbox-pin`, which bumps the matching pin in `setup.sh`, takes each release asset's SHA-256 from its GitHub digest, updates the version that `test/setup_test.sh` asserts, and commits both files once the setup tests pass. It does this for Neovim, lua-language-server, efm-langserver and tree-sitter-cli, whose devbox builds are upstream release downloads.

Two devbox builds are not published upstream, so `upgrade` refuses to bump them and leaves `setup.sh` unchanged: unison for Linux arm64, and tmux for both Linux architectures. Each is built by hand on a devbox, published to Stripe Artifactory under `thirdparty-managed`, and pinned by its content-addressed URL. Unison must match the laptop's Homebrew version on every devbox, because the work-notes sync needs the same Unison version at both ends, so build the arm64 binary before upgrading unison on the laptop. Every current devbox is arm64.

#### Unison for Linux arm64

The x86_64 devbox build is upstream's `unison-<version>-ubuntu-22.04-x86_64-static.tar.gz` release asset. The arm64 build is compiled from the release's source on an arm64 devbox with Ubuntu's OCaml, which was 4.14.1 for 2.54.0. The laptop's Homebrew Unison uses OCaml 5, and the two sync with each other.

On an arm64 devbox:

```sh
v=2.54.0
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y build-essential ocaml-nox curl ca-certificates
mkdir -p ~/unison-$v-build && cd ~/unison-$v-build
curl -fsSLO https://github.com/bcpierce00/unison/archive/refs/tags/v$v.tar.gz
tar xzf v$v.tar.gz && cd unison-$v
make tui
src/unison -version
strip src/unison
cp src/unison ~/unison-$v-linux-aarch64
sha256sum ~/unison-$v-linux-aarch64
```

`make tui` builds the text-only binary; the GTK and macOS GUIs are skipped. `src/unison -version` should print `unison version <version> (ocaml 4.14.1)`. The published artifact is the bare binary, not a tarball.

On the laptop, copy the binary and publish it:

```sh
scp <devbox-host>:unison-$v-linux-aarch64 ~/Downloads/
pay artifact:upload ~/Downloads/unison-$v-linux-aarch64 --json \
  --name unison/unison-$v-linux-aarch64 --owner js-infra \
  --description "Unison file synchronizer $v for Linux aarch64" \
  --source "Built from https://github.com/bcpierce00/unison/releases/tag/v$v on aarch64 devbox" \
  --version "$v"
```

The artifact URL is `https://artifactory-content.stripe.build/artifactory/thirdparty-managed/unison/unison-<version>-linux-aarch64/<sha256>/unison-<version>-linux-aarch64`. On a devbox, download that URL, check it with `sha256sum -c` against the binary's SHA-256, and run it with `-version` before changing `setup.sh`. Then set `UNISON_VERSION`, `UNISON_AARCH64_ARTIFACT_URL` and `UNISON_AARCH64_ARTIFACT_SHA256`, set `UNISON_X86_64_TARBALL_SHA256` from the GitHub digest of the new x86_64 release asset, and update the Unison file names that `test/setup_test.sh` asserts. Stop the devbox sync loops before upgrading either end.

#### tmux for Linux

tmux publishes only source, so both architectures are built on a devbox of that architecture, from the release tarball checked against Homebrew's SHA-256 for it. The 3.8a arm64 build used `./configure --disable-utf8proc --disable-jemalloc` and linked `libevent_core` statically from Ubuntu's `libevent-dev`, with `libevent-dev`, `bison` and `m4` fetched by `apt-get download` and unpacked with `dpkg -x` instead of installed. `configure` needs bison and m4 only for its yacc check; the source tarball already includes the generated parser. The extracted libevent package's `pkg-config` file names `/usr` as its prefix, so pass its headers and archive through `LIBEVENT_CORE_CFLAGS` and `LIBEVENT_CORE_LIBS`. Strip the binary, so that its only runtime libraries are glibc, `libtinfo`, `libm` and `libresolv`.

The artifact is `tmux-<version>-linux-<arch>.tar.gz`, containing only a root-owned executable named `tmux`, published with `pay artifact:upload` as `tmux/tmux-<version>-linux-<arch>.tar.gz` like Unison. Before publishing, start a private server with the deployed config (`tmux -f ~/.config/tmux/tmux.conf -L <test-socket> new-session -d`) and run `tests/tmux/test_hop_integration.py` with the candidate first on `PATH`. `setup.sh` pins tmux per architecture, so one architecture can move to a new version while the other stays. The build receipts for 3.8 and 3.8a, with the exact package versions, are in `~/stripe/work/projects/dotfiles/tmux-3.8*-upgrade-evidence/artifact-receipts.json`.