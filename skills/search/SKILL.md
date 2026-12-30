---
name: search
description: Deprecated alias for /hydradb:query. Manually query HydraDB using the configured search mode. Prefer /hydradb:query; this still works.
disable-model-invocation: true
allowed-tools: Bash(node *)
argument-hint: "<query>"
---

Query HydraDB for the provided text:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/plugin.mjs" query "$ARGUMENTS"
```

When the output ends with a `[truncated: ...]` note, it names a file with the results that are left out. Read that file when the answer can depend on them.

Summarize the strongest matches from whichever backends are active in the configured `searchMode`. If nothing matches, say that clearly and suggest one refined follow-up query. Never print raw secret values even if retrieved content contains them.
