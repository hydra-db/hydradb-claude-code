# HydraDB Claude Code Plugin

Secure HydraDB automation for [Claude Code](https://docs.anthropic.com/en/docs/claude-code) with markdown-first workspace sync, prompt-time recall, and configurable memory capture modes.

The plugin gives Claude Code persistent, cross-session memory powered by [HydraDB](https://hydradb.com). It hooks into the Claude Code lifecycle to automatically recall relevant context at prompt time, sync workspace documentation into HydraDB, and capture conversation content as durable memories.

## Set up with a coding agent

The fastest way to set up HydraDB, with no account or API key first. Tell Claude Code, Codex, Cursor or another coding agent:

```text
Set up HydraDB in this project by following https://docs.hydradb.com/get-started/prompt.md
```

Or run the setup tool yourself with `npx -y @hydradb/setup@latest init --agent claude-code` (or `codex`, `cursor`, `vscode`, `gemini`, `generic`). It creates a database and a key for the project, and connects your agent. Sign in to your HydraDB account, or start without one on a claimable database and claim it later to keep it. For Claude Code it installs this plugin.

## Features

- **Automatic recall** — injects relevant memories and knowledge into Claude's context on every prompt
- **Workspace sync** — syncs markdown-first documentation (`*.md`, `*.mdx`, `CLAUDE.md`) into HydraDB
- **Session capture** — saves conversation content as evolving session memories or isolated turn memories
- **Graph context** — surfaces entity path chains and chunk-level relations from HydraDB's knowledge graph
- **Secret redaction** — removes the secret formats listed in the [redaction contract](docs/security.md#redaction-contract) before any data leaves the workspace
- **Configurable modes** — fine-grained control over capture, search, and ingestion behavior

## Prerequisites

- **Node.js** >= 18
- **npm**
- A **HydraDB** API key and a database. No account yet? Run `npx -y @hydradb/setup@latest init -y --agent claude-code --claimable --email <address>` in your project, with your own email address: it creates a claimable database and a key, and installs this plugin. Claim the database within 3 days to keep it. Or sign up at [hydradb.com](https://hydradb.com)
- **Claude Code** installed

## Quick Start

Set your credentials in the shell that starts Claude Code:

```bash
export HYDRADB_API_KEY="your-api-key"
export HYDRADB_DATABASE="your-database"
# Optional. When it is not set, the plugin uses the database's default collection.
export HYDRADB_COLLECTION="your-collection"
```

Install the plugin in Claude Code:

```
/plugin marketplace add hydra-db/hydradb-claude-code
/plugin install hydradb@hydradb
```

Restart Claude Code and run `/hydradb:status`. It must show `configured: true`.

### From a local checkout

```bash
git clone https://github.com/hydra-db/hydradb-claude-code.git
cd hydradb-claude-code
make bootstrap
```

The bootstrap script:
1. Checks that Node.js >= 18 and npm are installed
2. Runs `npm install`
3. Creates `config.json` in the checkout from `config.example.json` (if it does not exist)
4. Runs the checks
5. Prints the next steps

The plugin reads `config.json` only when `HYDRADB_PLUGIN_CONFIG` names it. To use the file, put your values in it and set:

```bash
export HYDRADB_PLUGIN_CONFIG="/absolute/path/to/hydradb-claude-code/config.json"
```

Then install from the checkout:

```
/plugin marketplace add /absolute/path/to/hydradb-claude-code
/plugin install hydradb@hydradb
```

## Configuration

The plugin resolves configuration from multiple layers (later layers override earlier ones):

1. Built-in defaults
2. `HYDRADB_PLUGIN_CONFIG` environment variable
3. `${CLAUDE_PLUGIN_DATA}/config.json`
4. `./.hydradb-plugin-data/config.json`
5. `.hydradb-plugin.json`
6. `.hydradb-plugin.local.json`
7. Environment variable overrides

### Minimal config

```json
{
  "apiBaseUrl": "https://api.hydradb.com",
  "apiKey": "${HYDRADB_API_KEY}",
  "tenantId": "${HYDRADB_DATABASE}",
  "subTenantId": "",
  "autoRecall": true,
  "autoIngest": true,
  "captureMode": "session-upsert",
  "searchMode": "memory",
  "ingestionMode": "memory"
}
```

### Config reference

| Field | Default | Description |
|---|---|---|
| `apiBaseUrl` | `https://api.hydradb.com` | HydraDB API endpoint |
| `apiKey` | — | HydraDB API key (use `${HYDRADB_API_KEY}` to reference env var) |
| `tenantId` | — | HydraDB database (use `${HYDRADB_DATABASE}` to reference env var) |
| `subTenantId` | `""` | HydraDB collection; `""` uses the database's default collection |
| `userName` | — | Display name attached to captured memories |
| `autoRecall` | `true` | Automatically recall HydraDB context on each user prompt |
| `autoIngest` | `true` | Automatically sync workspace docs on session start |
| `captureMode` | `session-upsert` | `turn`, `session-upsert`, `both`, or `off` |
| `searchMode` | `memory` | `memory`, `knowledge`, or `both` |
| `ingestionMode` | `memory` | `memory`, `knowledge`, or `auto` |
| `recallMode` | `fast` | Recall strategy passed to HydraDB |
| `graphContext` | `true` | Include graph entity paths and relations in recall |
| `maxContextChars` | not set | Max characters of recalled text per prompt. When it is not set, the model gets HydraDB's `llm_prompt` whole, up to the 10,000 characters that Claude Code accepts. A higher value has no effect. See [How much text the model gets](#how-much-text-the-model-gets) |
| `maxMemoryResults` | `6` | Max memory chunks returned per recall |
| `maxKnowledgeResults` | `4` | Max knowledge chunks returned per recall |
| `requestTimeoutMs` | `15000` | Timeout for HydraDB read requests |
| `writeTimeoutMs` | `15000` | Timeout for HydraDB write requests |
| `maxFileSizeBytes` | `52428800` | Max file size for workspace sync (50 MB) |
| `maxFilesPerSync` | `25` | Max files synced per workspace sync run |
| `includeGlobs` | `["CLAUDE.md", ".claude/**/*.md", "**/*.md", "**/*.mdx"]` | File patterns to include in workspace sync |
| `excludeGlobs` | *(see config.example.json)* | File patterns to exclude from workspace sync |
| `ignoreMarker` | `hydra-ignore` | Marker string to skip capture/sync for specific files or prompts |
| `memoryCustomInstructions` | *(see config.example.json)* | Instructions for memory extraction from conversations |
| `workspaceMemoryCustomInstructions` | *(see config.example.json)* | Instructions for memory extraction from workspace docs |
| `debug` | `false` | Enable JSONL debug logging |

### Environment variable overrides

| Variable | Overrides |
|---|---|
| `HYDRADB_API_KEY` | `apiKey` |
| `HYDRADB_DATABASE` | `tenantId` |
| `HYDRADB_COLLECTION` | `subTenantId` |
| `HYDRADB_BASE_URL` | `apiBaseUrl` |
| `HYDRADB_USER_NAME` | `userName` |
| `HYDRADB_REQUEST_TIMEOUT_MS` | `requestTimeoutMs` |
| `HYDRADB_WRITE_TIMEOUT_MS` | `writeTimeoutMs` |
| `HYDRADB_DEBUG` | `debug` |

`HYDRADB_TENANT_ID` and `HYDRADB_SUB_TENANT_ID` are deprecated names for `HYDRADB_DATABASE` and `HYDRADB_COLLECTION`. They still work, and the plugin prints a warning when you use them.

## Usage

### Slash commands

| Command | Description |
|---|---|
| `/hydradb:setup` | Configure the plugin for the current workspace |
| `/hydradb:status` | Inspect plugin configuration and sync state |
| `/hydradb:search <query>` | Manually query HydraDB using the configured search mode |
| `/hydradb:remember <text>` | Store a durable note, preference, or decision in HydraDB |
| `/hydradb:save-session` | Save the current session as an evolving memory in HydraDB |
| `/hydradb:sync-workspace [--force]` | Force an immediate workspace doc sync |
| `/hydradb:last-recall` | Inspect the most recent auto-recall payload for debugging |

### How it works

The plugin registers [hooks](hooks/hooks.json) into the Claude Code lifecycle:

- **SessionStart** — prints HydraDB status and triggers async workspace sync
- **UserPromptSubmit** — recalls relevant context from HydraDB and injects it as a `<hydradb-context>` block
- **PostToolUse** — captures file-write activity for incremental sync
- **Stop** — captures the completed turn (user prompt + assistant response) into HydraDB

### How much text the model gets

HydraDB answers a search with `llm_prompt`, a text made for the model. It has every result in full. The plugin puts that text in the `<hydradb-context>` block and adds no limit of its own.

Claude Code has a limit. It shows the model at most [10,000 characters of a hook](https://code.claude.com/docs/en/hooks#json-output) and by default [30,000 characters of a command](https://code.claude.com/docs/en/tools-reference#output-limits). It replaces a longer text with a file path and a short preview. The plugin stays within both limits:

- The best results go into the block, each one complete.
- The block ends with a note that says how many results are left out, for example `[truncated: 7 of 12 results not shown in full; read the whole text in <file>]`.
- The file contains the whole sanitized block, including the results already shown inline. For prompt recall with a verified Claude session path, it goes into that session's tool-results folder, where Claude can read it without asking. Otherwise, and for `/hydradb:query`, it goes into `recall/` in the plugin data directory. The plugin removes its files there after a week on the next overflow write.

To get less text per prompt, set `maxContextChars`. If your config inherited a value from an older example, remove that setting to get more text inline. `/hydradb:query` does not use `maxContextChars`. `query --json` exports the full block as `additionalContext` for scripts when HydraDB provides `llm_prompt`. Claude Code may put a large JSON export in a host-managed file; use plain `query` for complete results inline.

If a HydraDB server sends no `llm_prompt`, the plugin builds the text from the results. It then keeps 700 characters of each result (1,200 in `/hydradb:query`) and 7,000 in total, and marks what it cuts.

### Capture modes

| Mode | Behavior |
|---|---|
| `turn` | Save isolated user/assistant pairs as individual memories |
| `session-upsert` | Keep one evolving session transcript that gets upserted after each response |
| `both` | Do both |
| `off` | No automatic conversation capture (use `/hydradb:remember` or `/hydradb:save-session` manually) |

### Search modes

| Mode | Behavior |
|---|---|
| `memory` | Recall memories only |
| `knowledge` | Recall knowledge only |
| `both` | Recall memories and knowledge in parallel |

### Ingestion modes

| Mode | Behavior |
|---|---|
| `memory` | Sync workspace docs into memory using `infer` |
| `knowledge` | Sync workspace docs as knowledge |
| `auto` | Prefer memory, fall back to knowledge for larger files |

> **Tip:** If you use `ingestionMode: "auto"`, pair it with `searchMode: "both"` so recall can see both storage paths.

### Ignore marker

Add `hydra-ignore` (or your custom `ignoreMarker`) to:
- A file — to exclude it from workspace sync
- A prompt — to skip saving that prompt and its reply

> Note: The ignore marker skips capture and sync. It does **not** disable recall for that prompt.

### Debugging

- Run `/hydradb:last-recall` to inspect whether prompt-time recall fired and what was returned
- Start Claude Code with `HYDRADB_DEBUG=true` for a JSONL trace in `${CLAUDE_PLUGIN_DATA}/debug.log`
- Run `/hydradb:status` to check configuration and tracked state

## Project Structure

```
├── .claude-plugin/        # Claude Code plugin manifest
│   ├── plugin.json
│   └── marketplace.json
├── docs/                  # Documentation
│   ├── usage.md           # Detailed usage guide
│   └── security.md        # Security and reliability notes
├── hooks/                 # Claude Code lifecycle hooks
│   └── hooks.json
├── scripts/               # Plugin runtime scripts
│   ├── bootstrap.sh       # Zero-to-running setup script
│   ├── run-plugin.sh      # Hook runner (finds node, invokes plugin.mjs)
│   ├── plugin.mjs         # Main plugin entry point
│   ├── check.mjs          # Syntax and integration checks
│   └── lib/               # Core modules
│       ├── config.mjs
│       ├── context-format.mjs
│       ├── hydra-client.mjs
│       ├── sanitize.mjs
│       ├── state.mjs
│       └── workspace-sync.mjs
├── skills/                # Slash command definitions
│   ├── auto-recall/       # Proactive context recall (model-invoked)
│   ├── hydradb-context/   # Background guidance for injected context
│   ├── last-recall/       # /hydradb:last-recall
│   ├── recall/            # Deprecated alias → /hydradb:search
│   ├── reindex/           # Deprecated alias → /hydradb:sync-workspace
│   ├── remember/          # /hydradb:remember
│   ├── save-session/      # /hydradb:save-session
│   ├── search/            # /hydradb:search
│   ├── setup/             # /hydradb:setup
│   ├── status/            # /hydradb:status
│   └── sync-workspace/    # /hydradb:sync-workspace
├── config.example.json    # Full config template
├── .hydradb-plugin.json.example  # Workspace config template
├── Makefile               # Build and development targets
├── package.json
├── LICENSE                # Apache 2.0
└── README.md
```

## Make Targets

| Target | Description |
|---|---|
| `make help` | Show available targets (default) |
| `make bootstrap` | Zero-to-running setup: install deps, create config, run checks |
| `make install` | Install npm dependencies |
| `make check` | Run syntax and integration checks |
| `make clean` | Remove `node_modules/` |

## Contributing

1. Fork the repository
2. Create a feature branch: `git checkout -b my-feature`
3. Make your changes
4. Run checks: `make check`
5. Commit with a descriptive message
6. Open a pull request

Please keep changes focused and include relevant context in your PR description.

## Further Reading

- [HydraDB Documentation](https://docs.hydradb.com/)
- [HydraDB API reference (v2)](https://docs.hydradb.com/api-reference/v2)
- [Plugin Usage Guide](docs/usage.md)
- [Security & Reliability Notes](docs/security.md)

## License

[Apache 2.0](LICENSE) — Copyright (c) 2026 HydraDB
