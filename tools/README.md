# tools

`sync-fork.mjs` brings one HydraDB coding-agent plugin (a fork of this one for another host) up
to this repository's engine, and gives it this repository's end-to-end suite set up for its host.
It writes files into the fork checkout and never commits. Nothing here ships: `package.json`
`files` leaves `tools/` out of the package.

## What it does

Each step includes the one before it, so a rerun converges on the same tree:

- `engine`: copies the engine (`scripts/plugin.mjs`, `scripts/lib/*`), `CONTRACT.md`, and the unit
  checks when the fork already runs them, then applies the fork additions in the edit table.
- `label`: also labels what the plugin stores with the host (memory titles, `source` on synced files).
- `suite`: also writes `e2e/`, with `e2e/lib/host.mjs` generated from the host's settings, and the
  `test:e2e` and `e2e:record` npm scripts.
- `all`: also writes `.github/workflows/e2e.yml`.

Everything a fork keeps that this repository does not have is an edit in the table at the bottom of
the script, with its reason. An edit whose text this repository no longer has stops the run, so a
change here surfaces as a decision instead of drifting into a fork.

## Per-host settings

The `HOSTS` table at the top of the script. Hook stdin is `claude` (https://code.claude.com/docs/en/hooks)
or `cursor` (https://cursor.com/docs/hooks); hook output is `nested` (`hookSpecificOutput`) or
`flat` (`additional_context`).

| Host | Name, `source` | Hooks | Stdin | Output | Hooks run from | Root and data variables | Check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `codex` | Codex, `codex-plugin` | `hooks/hooks.json`, nested | claude | nested | project | `PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT`; `PLUGIN_DATA`, `CLAUDE_PLUGIN_DATA` | `scripts/check.mjs` |
| `grok` | Grok Build, `grok-plugin` | `hooks/hooks.json`, nested | claude | nested | project | `CLAUDE_PLUGIN_ROOT`; `CLAUDE_PLUGIN_DATA` | `scripts/check-runner.mjs` |
| `muse-code` | Muse Code, `muse-code-plugin` | `.muse/hooks.json`, nested | claude | nested | project | none | `scripts/check-runner.mjs` |
| `cursor` | Cursor, `cursor-plugin` | `hooks/hooks.json`, flat | cursor | flat | plugin install directory, except `stop` | `CURSOR_PLUGIN_ROOT`; none | `scripts/check.mjs` |
| `deepseek` | DeepSeek Harness, `deepseek-plugin` | `index.js` shim | claude | nested | project | none | `scripts/check-runner.mjs` |
| `openclaw` | OpenClaw, `openclaw-plugin` | `index.js` shim | claude | nested | project | none | `scripts/check-runner.mjs` |
| `opencode` | OpenCode, `opencode-plugin` | `.opencode/plugins/hydradb.js` shim | claude | nested | project | none | `scripts/check-runner.mjs` |

A host also has `envPrefix` (the legacy environment prefix its users set, read after `HYDRADB_*`),
`adapter` (for a shim: each handler it registers and the engine subcommand that handler starts), and
`known` (live scenarios the host cannot pass, each with the id of the finding that tracks it; they
report as TODO until fixed).

## Running it against a fork

```bash
git clone https://github.com/hydra-db/hydradb-cursor-plugin.git ../hydradb-cursor-plugin
node tools/sync-fork.mjs --cc . --fork ../hydradb-cursor-plugin --host cursor --step all
cd ../hydradb-cursor-plugin
git status --short
npm install && npm run check
```

`--cc` is this checkout, `--fork` the fork checkout, `--host` a key of `HOSTS`, and `--step`
defaults to `all`. On a fork that is already in sync, `--step all` leaves `git status` clean; that
is the proof the fork carries nothing the table does not explain.
