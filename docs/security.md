# Security And Reliability Notes

This document summarizes the current safeguards in the HydraDB Claude Code plugin, plus the limits users should understand before enabling automation.

## Current safeguards

- secrets are redacted before prompt capture, manual memory save, workspace sync, and injected recall formatting
- common sensitive files and paths are excluded before sync
- markdown-style docs are synced by default, not source code
- recalled HydraDB content is wrapped as reference-only context
- prompts with the ignore marker skip HydraDB capture
- workspace knowledge fallback uses synthetic `hydradb://workspace/...` URLs instead of local absolute paths
- sync state tracks digests so unchanged files are not re-uploaded every time

## Current reliability improvements

- `captureMode`, `searchMode`, and `ingestionMode` are explicit and configurable
- config warnings now flag common ingest/recall mismatches
- invalid boolean environment variables now produce config notes instead of silently becoming `false`
- configurable HydraDB read and write timeouts keep stalled network calls from consuming the full hook budget
- session-upsert mode now keeps short turns in the local session transcript
- session state merging is timestamp-aware for prompt buffers, turn buffers, turn capture hashes, and session transcript hashes
- prompt-time context injection now preserves graph paths, chunk relations, and additional context returned by HydraDB

## Remaining limits

### Remote purge gap

The plugin now cleans up deleted or newly excluded sources during full workspace syncs when they were synced as knowledge. It also deletes memory-mode workspace sources during full syncs using the same stable source ids that are used during upsert.

This means stale content can still remain in HydraDB when:

- a user lowers `maxMemoryCharsPerChunk` enough to reintroduce client-side `:chunk:n` memory tails and then a file shrinks
- a partial sync is run against only a touched-file subset, since remote cleanup only runs on full workspace reconciliation

The default config now avoids client-side memory chunking for normal markdown files by allowing up to 50 MB per synced file, which removes the common stale-tail case for memory sync.

### Hook overlap is reduced, not eliminated

The local session state merge is safer than before, but it is not a full locking or compare-and-swap system. Extremely overlapping hooks for the same session can still be tricky.

### Search and ingestion still need sane mode choices

The plugin now warns about mismatched `ingestionMode` and `searchMode`, but it still allows those combinations because advanced users may want them.

### Redaction contract

Redaction is a pattern list, so it covers named formats only. These formats are removed before text leaves the machine. Each one has a case in `tests/engine.test.mjs` (`redaction removes every common secret shape` proves the removal, `redaction keeps the references and code around a redacted value` proves what stays, `redaction stays fast on long runs of name characters` proves linear time):

1. Provider tokens by prefix: Anthropic `sk-ant-`, OpenAI `sk-` / `sk-proj-` / `sk-svcacct-` / `sk-admin-`, GitHub `ghp_` / `gho_` / `ghu_` / `ghs_` / `ghr_` / `github_pat_`, AWS key ids (`AKIA`, `ASIA`, ...), Slack `xox*-` tokens and `hooks.slack.com` URLs, Stripe `sk_` / `rk_` live and test keys and `whsec_`, Google `AIza`, npm `npm_`, and JWTs.
2. PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`).
3. `Authorization` values: `Bearer` tokens and `Basic` credentials, in any letter case and length.
4. The password in a URL (`scheme://user:password@host`, `scheme://:password@host`).
5. An AWS-style secret: 32 to 64 Base64 characters after the word `secret`.
6. The value of a credential name. The name ends in `secret`, `token`, `password`, `passwd`, `pwd`, `api_key`, `access_key`, `private_key` or `credential(s)`, in any letter case and with any prefix. It is assigned with `=`, `:`, `==`, `===` or `=>` in `.env`, shell, YAML, JSON or code. This covers quoted values of any length, bare values to the next space or statement, next-line values, YAML key lines to the end of the line, and the rest of the line after a compact `==` / `===` / `=>`. A value that only points at a secret (`$VAR`, `${VAR}`, `process.env.X`, a call in code, a type, a placeholder) stays.
7. Unnamed random runs: 32 or more key characters that mix upper case, lower case and digits, with high entropy.
8. The configured HydraDB API key, wherever it appears.

Other formats (for example names like `DB_PASS`, connection strings such as `AccountKey=...`, more provider prefixes, short unnamed secrets, and encoded values) are not covered yet. They are tracked in [OSS-102](https://linear.app/hydradb/issue/OSS-102/coding-plugins-extend-secret-redaction-to-more-formats). Users should still avoid broadly syncing sensitive workspaces unless they understand the risk.

## Recommended safer defaults

For most teams, this is the safest high-automation starting point:

```json
{
  "captureMode": "session-upsert",
  "searchMode": "memory",
  "ingestionMode": "memory",
  "includeGlobs": [
    "CLAUDE.md",
    ".claude/**/*.md",
    "**/*.md",
    "**/*.mdx"
  ],
  "ignoreMarker": "hydra-ignore"
}
```

If a team wants stronger control, disable auto conversation writes:

```json
{
  "captureMode": "off"
}
```
