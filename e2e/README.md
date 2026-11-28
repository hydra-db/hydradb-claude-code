# End-to-end suite

This suite runs the shipped plugin the way Claude Code runs it: each hook and command is a
subprocess of `bash scripts/run-plugin.sh <subcommand>`, fed the stdin JSON Claude Code sends
for that event, with its own `HOME`, `CLAUDE_PLUGIN_DATA` and project directory. No test imports
the plugin's internals. Nothing from your shell reaches the plugin except `PATH`.

It exists because the unit checks replace the HTTP layer with fakes, so they assert the request
their author believed in. The suite catches two classes of bug those checks cannot: a request
the API refuses, and output that loses what was stored.

## The two tiers

Live tier (`e2e/live.test.mjs`):
- Runs against a real HydraDB API. Skips entirely unless `HYDRADB_E2E=1`.
- Creates one throwaway database (`e2e-plugin-<utc stamp>-<4 letters>`) over HTTP, because the
  plugin has no database command, and deletes it at the end, also when scenarios fail.
- Seeds everything through the plugin first (notes, a captured session, a workspace synced by
  the SessionStart and PostToolUse hooks), waits once for indexing, then runs the read
  scenarios. A run takes about a minute on staging.
- Reads back what the plugin wrote: through the plugin's own `query` command and
  UserPromptSubmit hook where it has them, otherwise with direct `GET /context/status`,
  `POST /context/list` and `GET /context/inspect` calls. Those direct calls carry the header
  `X-HydraDB-E2E-Harness: 1`; the plugin's own requests never do.
- Fails when a hook in `hooks/hooks.json`, a subcommand or alias in `scripts/plugin.mjs`, or
  an ingest mode in its usage text has no live scenario (`surface.completeness`).

Simulated tier (`e2e/simulated.test.mjs`):
- Runs offline inside `npm run check`. No network, no secrets.
- `e2e/simulator.mjs` listens on `127.0.0.1` and answers from `e2e/fixtures/api-responses.json`,
  which was recorded from the real API.
- Cases are generated from a table: every route family the plugin calls (ingest, query,
  delete), times every simulated result (400, 401, 403, 404, 429, 500, 503, connection reset,
  a reply slower than the timeout, a non-JSON 200, `{}`, an empty result list), times every
  hook or command that reaches that family.
- Each case checks the hook contract Claude Code relies on (never exit 2, never hang past the
  budget in `hooks/hooks.json`, print nothing or one valid JSON object), that the failure is
  reported with its status and the server's message, that a write with an ambiguous outcome is
  sent once, that the API key is never printed, and that the Stop hook keeps a failed capture
  queued and sends it with the next turn.
- It also checks every recorded ingest body against the keys and types the API accepts, and
  that every registered hook and command ran at least once.

## Running

Simulated tier:

```bash
npm install
npm run check
```

or only this tier: `node --test e2e/simulated.test.mjs`.

Live tier:

```bash
HYDRADB_E2E=1 \
HYDRADB_E2E_BASE_URL=https://api-v2-go.staging.hydradb.com \
HYDRADB_E2E_API_KEY=... \
npm run test:e2e
```

The live tier needs no `npm install`: the SDK is vendored and the runner is `node:test`.

## Environment

- `HYDRADB_E2E`: set to `1` to run the live tier. Without it every live scenario skips.
- `HYDRADB_E2E_BASE_URL`: the API to test. Required for live; there is no default.
- `HYDRADB_E2E_API_KEY`: a key for that API. Required for live. Use a key for an empty test
  workspace.
- `HYDRADB_E2E_DATABASE`: optional. Seed into this existing database and never delete it.
- `HYDRADB_E2E_RESULTS`: optional file path. The live run writes its results JSON there, also
  when scenarios fail.

The suite hands these to the plugin under the plugin's own names (`HYDRADB_API_KEY`,
`HYDRADB_DATABASE`, `HYDRADB_COLLECTION` set empty, `HYDRADB_BASE_URL`). With `HYDRADB_E2E=1`
and the URL or key missing, the run fails and names the missing variable.

In CI, `.github/workflows/e2e.yml` runs the live tier nightly, on demand, and on pull requests
from this repository's branches. It reads the secret `HYDRADB_E2E_API_KEY` and the repository
variable `HYDRADB_E2E_BASE_URL`, and ends green with a notice when the secret is absent. The
run writes its scenario list to the job summary and uploads the results file.

## Adding a scenario

Live:
- Add any new seed step to `seedEverything` in `e2e/live.test.mjs`, so the single wait covers it.
- Add `scenario("<area>.<what>", { covers: ["cmd:<name>"] }, async () => { ... })`. `covers`
  names the surface keys it drives (`hook:<Event>:<subcommand>`, `cmd:<name>`,
  `cmd:ingest --<flag>`, `alias:<name>`). A key nobody covers fails `surface.completeness`;
  list it in `EXCLUDED` with a reason only when it cannot be driven against a real API.
- Assert what a user sees: exit codes, printed output, stored content read back whole, ids and
  statuses. Never assert on text a model produced.

Simulated:
- A new route family goes in `FAMILIES` in `e2e/simulator.mjs`, with recorded answers.
- A new hook or command that reaches a family goes in `DRIVERS` in `e2e/simulated.test.mjs`;
  it then runs against every simulated result. Anything else goes in the good-answers list.

A scenario that exposes a product bug asserts the correct behaviour and passes the finding id
to `expectCorrect` (live: the `finding` option). It reports as TODO while the bug is there and
fails once the bug is fixed, so the marker has to come off.

## Re-recording the simulator fixtures

```bash
HYDRADB_E2E_BASE_URL=https://api-v2-go.staging.hydradb.com HYDRADB_E2E_API_KEY=... npm run e2e:record
```

`e2e/record.mjs` creates its own throwaway database, records one good call, an invalid body, a
bad key and a missing database for each route family, redacts the key and any presigned URL,
writes `e2e/fixtures/api-responses.json` and deletes the database. Review the diff before
committing it. The 403, 429, 500 and 503 answers cannot be provoked on demand, so the simulator
builds them from the recorded error envelope with the status, code and message the API server
sends for them.
