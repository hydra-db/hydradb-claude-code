// Regression tests for the shared engine: hook exit time with the API down, the host-side engine
// runner, parallel state writes, secret redaction, env-only configuration, and the bootstrap
// script. Every test runs offline against temp dirs and local fakes.
//
//   node --test tests/engine.test.mjs

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = path.join(ROOT, "scripts", "plugin.mjs");

// A developer shell configured for HydraDB must not reach these tests.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^HYDRA(DB)?_/.test(name)));

// Real path: sync state keys files by their resolved path, so tests compare resolved paths too.
const tempDir = (label) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `hydradb-engine-${label}-`)));

/** A localhost port with nothing listening on it. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Run the engine as a host hook does; resolve with its output and how long the process lived. */
function runHook(subcommand, { env, cwd, stdin = "{}", args = [] }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [PLUGIN, subcommand, ...args], { cwd, env: { ...CLEAN_ENV, ...env } });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code, ms: Date.now() - started, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })
    );
    child.stdin.end(stdin);
  });
}

// ---- API down: hooks exit when their work is done -----------------------------------------

test("hooks exit soon after the API refuses the connection, not after the request timeout", async () => {
  const port = await closedPort();
  const dataDir = tempDir("down-data");
  const workspace = tempDir("down-ws");
  const env = {
    HYDRADB_API_KEY: "test-key",
    HYDRADB_DATABASE: "test-db",
    HYDRADB_COLLECTION: "test-collection",
    HYDRADB_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_PLUGIN_DATA: dataDir
  };
  const prompt = await runHook("user-prompt-submit", {
    env,
    cwd: workspace,
    stdin: JSON.stringify({ session_id: "down", prompt: "what database does the billing service use?" })
  });
  assert.equal(prompt.code, 0);
  assert.match(prompt.stdout, /recall was unavailable/, "the hook still reports the failed recall");
  assert.ok(prompt.ms < 5000, `user-prompt-submit took ${prompt.ms} ms with the API down`);

  const stop = await runHook("stop", {
    env,
    cwd: workspace,
    stdin: JSON.stringify({ session_id: "down", last_assistant_message: "The billing service uses Postgres 16." })
  });
  assert.equal(stop.code, 0);
  assert.ok(stop.ms < 5000, `stop took ${stop.ms} ms with the API down`);
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(state.sessions.down.turns.length, 1, "the turn stays on disk for the next stop to retry");
});

test("after one connection failure the other calls in the same process fail at once", async () => {
  const { createHydraWrapper } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/hydra/index.mjs")).href);
  let calls = 0;
  const refused = async () => {
    calls += 1;
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
    throw new TypeError("fetch failed", { cause });
  };
  const wrapper = createHydraWrapper({ apiKey: "test-api-key-oss81", tenantId: "db", subTenantId: "", baseUrl: "http://127.0.0.1:9", fetch: refused });
  await assert.rejects(wrapper.context.query({ query: "first" }), /ECONNREFUSED/);
  await assert.rejects(wrapper.context.query({ query: "second" }), /ECONNREFUSED/);
  await assert.rejects(wrapper.context.ingest({ memories: [{ text: "x" }] }), /ECONNREFUSED/);
  assert.equal(calls, 1, "only the first call goes to the network");
});

// ---- the engine runner the JS-shim hosts use -----------------------------------------------

const runnerModule = () => import(pathToFileURL(path.join(ROOT, "scripts/lib/engine-runner.mjs")).href);

/** A stand-in for scripts/run-plugin.sh: logs its start and end, sleeps FAKE_SLEEP, echoes stdin. */
function fakeRunner() {
  const dir = tempDir("runner");
  const script = path.join(dir, "run-plugin.sh");
  fs.writeFileSync(
    script,
    [
      "#!/usr/bin/env bash",
      'input="$(cat)"',
      'echo "start $1 $input${FAKE_LATE:+ late=$FAKE_LATE}" >> "$FAKE_LOG"',
      'sleep "${FAKE_SLEEP:-0}"',
      'echo "end $1 $input" >> "$FAKE_LOG"',
      'printf \'{"hookSpecificOutput":{"additionalContext":"ctx for %s"}}\\n\' "$input"'
    ].join("\n"),
    { mode: 0o755 }
  );
  return { script, log: path.join(dir, "log.txt") };
}

const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);

test("an awaited engine run does not block the host's event loop", async () => {
  const { createEngineRunner } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({ runner: fake.script, env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "1" }) });
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 50);
  const out = await runner.run("user-prompt-submit", "q1", { lane: "turn:a" });
  clearInterval(timer);
  assert.match(out, /ctx for q1/);
  assert.ok(ticks >= 10, `the event loop ran ${ticks} times during a 1 s engine run`);
});

test("a background engine run returns at once and finishes on its own", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({ runner: fake.script, env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "1" }) });
  const started = Date.now();
  runner.start("stop", "turn-1", { lane: "turn:a" });
  assert.ok(Date.now() - started < 100, "start() must not wait for the engine");
  await whenIdle();
  assert.deepEqual(readLog(fake.log), ["start stop turn-1", "end stop turn-1"]);
});

test("runs in one lane happen one at a time, in the order they were asked for", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({ runner: fake.script, env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "0.3" }) });
  runner.start("stop", "turn-1", { lane: "turn:a" });
  const recall = runner.run("user-prompt-submit", "turn-2", { lane: "turn:a" });
  runner.start("stop", "turn-2", { lane: "turn:a" });
  assert.match(await recall, /ctx for turn-2/);
  await whenIdle();
  assert.deepEqual(readLog(fake.log), [
    "start stop turn-1",
    "end stop turn-1",
    "start user-prompt-submit turn-2",
    "end user-prompt-submit turn-2",
    "start stop turn-2",
    "end stop turn-2"
  ]);
});

test("an engine run that outlives its budget is stopped and yields no output", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({
    runner: fake.script,
    env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "5" }),
    recallTimeoutMs: 300,
    backgroundTimeoutMs: 300
  });
  const started = Date.now();
  assert.equal(await runner.run("user-prompt-submit", "slow", { lane: "turn:b" }), "");
  runner.start("stop", "slow", { lane: "turn:b" });
  await whenIdle();
  assert.ok(Date.now() - started < 3000, `the runs took ${Date.now() - started} ms`);
  assert.ok(!readLog(fake.log).some((line) => line.startsWith("end")), "the stopped runs never finished");
});

test("a recall's time limit includes the time it waits behind a capture", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({
    runner: fake.script,
    env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "2" }),
    recallTimeoutMs: 300
  });
  runner.start("stop", "turn-1", { lane: "turn:c" });
  const started = Date.now();
  assert.equal(await runner.run("user-prompt-submit", "turn-2", { lane: "turn:c" }), "");
  assert.ok(Date.now() - started < 1000, `recall answered after ${Date.now() - started} ms`);
  await whenIdle();
  assert.deepEqual(readLog(fake.log), ["start stop turn-1", "end stop turn-1"], "the expired recall never started");
});

test("a prompt whose recall time ran out is still recorded, after the capture, without recall", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({
    runner: fake.script,
    env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "1" }),
    recallTimeoutMs: 300
  });
  runner.start("stop", "turn-1", { lane: "turn:d" });
  assert.equal(await runner.run("user-prompt-submit", "turn-2", { lane: "turn:d", late: { FAKE_LATE: "no-recall" } }), "");
  await whenIdle();
  assert.deepEqual(readLog(fake.log), [
    "start stop turn-1",
    "end stop turn-1",
    "start user-prompt-submit turn-2 late=no-recall",
    "end user-prompt-submit turn-2"
  ]);
});

test("background runs with no lane start at once", async () => {
  const { createEngineRunner, whenIdle } = await runnerModule();
  const fake = fakeRunner();
  const runner = createEngineRunner({ runner: fake.script, env: () => ({ ...CLEAN_ENV, FAKE_LOG: fake.log, FAKE_SLEEP: "0.6" }) });
  const started = Date.now();
  runner.start("post-tool-use", "a.md");
  runner.start("post-tool-use", "b.md");
  await whenIdle();
  assert.ok(Date.now() - started < 1100, `two 0.6 s runs took ${Date.now() - started} ms`);
});

// ---- parallel sessions -------------------------------------------------------------------

test("parallel writers to state.json lose no session's turns", async () => {
  const dataDir = tempDir("state");
  // A large state makes each write slow enough for the writers to overlap.
  const files = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`/w/doc-${i}.md`, { digest: "x".repeat(64), relPath: `doc-${i}.md` }]));
  fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, files, sessions: {}, lastSessionId: "", lastRecall: null }));
  const stateUrl = pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href;
  const writer = `
    const { readState, writeState } = await import(${JSON.stringify(stateUrl)});
    const [dir, id, count] = process.argv.slice(1);
    for (let i = 0; i < Number(count); i++) {
      const state = await readState(dir);
      const session = (state.sessions[id] ||= {});
      session.turns = [...(session.turns || []), { user: id + "-" + i }];
      session.turnsUpdatedAt = new Date().toISOString();
      await writeState(dir, state);
    }`;
  const sessions = ["A", "B", "C", "D"];
  const count = 20;
  await Promise.all(
    sessions.map(
      (id) =>
        new Promise((resolve, reject) =>
          execFile(process.execPath, ["--input-type=module", "-e", writer, dataDir, id, String(count)], (error) => (error ? reject(error) : resolve()))
        )
    )
  );
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  const turns = Object.fromEntries(sessions.map((id) => [id, state.sessions[id]?.turns?.length ?? 0]));
  assert.deepEqual(turns, Object.fromEntries(sessions.map((id) => [id, count])));
  assert.equal(Object.keys(state.files).length, 3000);
  assert.ok(!fs.existsSync(path.join(dataDir, "state.json.lock")), "the lock is released");
});

test("a writer that read the state earlier does not put back another session's data or an older file digest", async () => {
  const { readState, writeState } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("stale");
  const seed = await readState(dataDir);
  seed.sessions.A = { pendingCaptures: [], turns: [] };
  seed.files["/w/doc.md"] = { digest: "old", relPath: "doc.md" };
  await writeState(dataDir, seed);

  const slow = await readState(dataDir); // a hook that started earlier, for session B
  const fast = await readState(dataDir); // session A's stop, and a sync of doc.md
  fast.sessions.A.pendingCaptures = [{ sourceId: "turn-1" }];
  fast.files["/w/doc.md"] = { digest: "new", relPath: "doc.md" };
  await writeState(dataDir, fast);
  slow.sessions.B = { turns: [{ user: "b" }], turnsUpdatedAt: new Date().toISOString() };
  await writeState(dataDir, slow);

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.deepEqual(state.sessions.A.pendingCaptures, [{ sourceId: "turn-1" }]);
  assert.equal(state.files["/w/doc.md"].digest, "new");
  assert.equal(state.sessions.B.turns.length, 1);
});

test("a lock left by a process that exited is taken over at once", async () => {
  const { readState, writeState } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("dead-lock");
  const gone = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => gone.on("close", resolve));
  fs.writeFileSync(path.join(dataDir, "state.json.lock"), `${gone.pid}:left-behind`);
  const state = await readState(dataDir);
  state.lastSessionId = "after-crash";
  const started = Date.now();
  await writeState(dataDir, state);
  assert.ok(Date.now() - started < 1000, `the write waited ${Date.now() - started} ms`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).lastSessionId, "after-crash");
  assert.ok(!fs.existsSync(path.join(dataDir, "state.json.lock")));
});

test("a file record that a sync removed is not put back by an older reader", async () => {
  const { readState, writeState } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("removed");
  const seed = await readState(dataDir);
  seed.files["/w/gone.md"] = { digest: "x", relPath: "gone.md" };
  await writeState(dataDir, seed);
  const older = await readState(dataDir);
  const sync = await readState(dataDir);
  delete sync.files["/w/gone.md"];
  await writeState(dataDir, sync, { removedFilePaths: ["/w/gone.md"] });
  older.sessions.s = { turns: [{ user: "u" }], turnsUpdatedAt: new Date().toISOString() };
  await writeState(dataDir, older);
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(state.files["/w/gone.md"], undefined);
  assert.equal(state.sessions.s.turns.length, 1);
});

test("the last hook that chooses a session sets lastSessionId, and a sync does not reset it", async () => {
  const { readState, selectSession, writeState } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("last-session");
  const lastSession = () => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).lastSessionId;
  const seed = await readState(dataDir);
  selectSession(seed, "A");
  await writeState(dataDir, seed);

  const stopA = await readState(dataDir);
  const stopB = await readState(dataDir);
  const sync = await readState(dataDir);
  selectSession(stopB, "B");
  await writeState(dataDir, stopB);
  selectSession(stopA, "A"); // the same id it read, chosen again by a later stop
  await writeState(dataDir, stopA);
  assert.equal(lastSession(), "A");

  const stopC = await readState(dataDir);
  selectSession(stopC, "C");
  await writeState(dataDir, stopC);
  sync.files["/w/doc.md"] = { digest: "d", relPath: "doc.md" };
  await writeState(dataDir, sync); // read when A was current; chose no session
  assert.equal(lastSession(), "C");
});

test("an old lock that cannot be read is taken over", async () => {
  const { readState, writeState } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("unreadable-lock");
  const lock = path.join(dataDir, "state.json.lock");
  fs.writeFileSync(lock, "1:x", { mode: 0o000 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const state = await readState(dataDir);
  state.lastSessionId = "after";
  const started = Date.now();
  await writeState(dataDir, state);
  assert.ok(Date.now() - started < 2000, `the write waited ${Date.now() - started} ms`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).lastSessionId, "after");
});

test("workspace syncs in parallel processes run one at a time", async () => {
  const dataDir = tempDir("sync-lock");
  const log = path.join(dataDir, "log.txt");
  const stateUrl = pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href;
  const worker = `
    import fs from "node:fs";
    const { withWorkspaceSyncLock } = await import(${JSON.stringify(stateUrl)});
    const [dir, log, id] = process.argv.slice(1);
    await withWorkspaceSyncLock(dir, async () => {
      fs.appendFileSync(log, "in " + id + "\\n");
      await new Promise((resolve) => setTimeout(resolve, 300));
      fs.appendFileSync(log, "out " + id + "\\n");
    });`;
  await Promise.all(
    ["1", "2", "3"].map(
      (id) =>
        new Promise((resolve, reject) =>
          execFile(process.execPath, ["--input-type=module", "-e", worker, dataDir, log, id], (error) => (error ? reject(error) : resolve()))
        )
    )
  );
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  for (let i = 0; i < lines.length; i += 2) {
    assert.equal(lines[i].replace("in ", ""), lines[i + 1].replace("out ", ""), `overlapping syncs: ${lines.join(", ")}`);
  }
});

test("an edit made while another sync holds the lock is queued, and the hook does not wait", async () => {
  const { takePendingSyncPaths, withWorkspaceSyncLock } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("queued-edit");
  const workspace = tempDir("queued-edit-ws");
  fs.writeFileSync(path.join(workspace, "notes.md"), "# Notes\n");
  let hook;
  await withWorkspaceSyncLock(dataDir, async () => {
    hook = await runHook("post-tool-use", {
      cwd: workspace,
      env: {
        HYDRADB_API_KEY: "test-key",
        HYDRADB_DATABASE: "test-db",
        HYDRADB_BASE_URL: `http://127.0.0.1:${await closedPort()}`,
        CLAUDE_PLUGIN_DATA: dataDir
      },
      stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: path.join(workspace, "notes.md") } })
    });
  });
  assert.equal(hook.code, 0, hook.stderr);
  assert.ok(hook.ms < 5000, `the hook waited ${hook.ms} ms`);
  assert.deepEqual(await takePendingSyncPaths(dataDir, tempDir("other-project")), [], "another project's queue is separate");
  assert.deepEqual(await takePendingSyncPaths(dataDir, workspace), [path.join(workspace, "notes.md")]);
  assert.deepEqual(await takePendingSyncPaths(dataDir, workspace), [], "taking the queue clears it");
});

test("a queued file that was deleted is dropped from the queue, and the other edits are synced", async () => {
  const { addPendingSyncPaths, takePendingSyncPaths } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("deleted-edit");
  const workspace = tempDir("deleted-edit-ws");
  const kept = path.join(workspace, "kept.md");
  fs.writeFileSync(kept, "# Kept\n\nedited text\n");
  await addPendingSyncPaths(dataDir, workspace, [path.join(workspace, "renamed-away.md")]);
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const ids = [...new Set([...Buffer.concat(chunks).toString("utf8").matchAll(/claude-file:[0-9a-f]+(?::\d+)?/g)].map((m) => m[0]))];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { success: true, results: ids.map((id) => ({ id, status: "queued" })) }, meta: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let hook;
  try {
    hook = await runHook("post-tool-use", {
      cwd: workspace,
      env: { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_PLUGIN_DATA: dataDir },
      stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: kept } })
    });
  } finally {
    server.close();
  }
  assert.equal(hook.code, 0, hook.stderr);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).files[kept], "the edited file is recorded");
  assert.deepEqual(await takePendingSyncPaths(dataDir, workspace), [], "the missing file is not queued again");
});

test("queued edits beyond the batch limit are all synced, in later batches", async () => {
  const { addPendingSyncPaths, takePendingSyncPaths } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const dataDir = tempDir("batched-edits");
  const workspace = tempDir("batched-edits-ws");
  const files = ["a.md", "b.md", "c.md"].map((file) => path.join(workspace, file));
  for (const file of files) fs.writeFileSync(file, `# ${path.basename(file)}\n\nedited text\n`);
  fs.writeFileSync(path.join(workspace, ".hydradb-plugin.json"), JSON.stringify({ maxFilesPerSync: 1 }));
  await addPendingSyncPaths(dataDir, workspace, files.slice(1));
  // A capture API: accepts every memory and records its source id.
  const uploaded = [];
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const ids = [...body.matchAll(/claude-file:[0-9a-f]+(?::\d+)?/g)].map((match) => match[0]);
      uploaded.push(...ids);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { success: true, results: [...new Set(ids)].map((id) => ({ id, status: "queued" })) }, meta: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const hook = await runHook("post-tool-use", {
      cwd: workspace,
      env: {
        HYDRADB_API_KEY: "test-key",
        HYDRADB_DATABASE: "test-db",
        HYDRADB_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        CLAUDE_PLUGIN_DATA: dataDir
      },
      stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: files[0] } })
    });
    assert.equal(hook.code, 0, hook.stderr);
  } finally {
    server.close();
  }
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.deepEqual(Object.keys(state.files).sort(), [...files].sort(), "every queued file was synced and recorded");
  assert.deepEqual(await takePendingSyncPaths(dataDir, workspace), []);
});

// ---- secret redaction --------------------------------------------------------------------

// Built at run time so the source holds no complete credential.
const join = (...parts) => parts.join("");
const SECRETS = {
  "AWS secret key after a keyword": ["aws_secret_access_key = ", join("wJalrXUtnrFEMI/K7MDE", "NG/bPxRfiCYEXAMPLEKEY")],
  "AWS secret key after 'secret'": ["my AKIA key and secret ", join("Zq4vR8tY2uI6oP0aS3dF", "7gH1jK5lX9cV2bN6mQ8w")],
  "slashed secret after 'secret'": ["secret ", join("wJalrXUtnrFEMI/K7MDE", "NG/bPxRfiCYEXAMPLEKEY")],
  "AWS secret key in .env": ["AWS_SECRET_ACCESS_KEY=", join("Lm3nB5vC7xZ9aS1dF3gH", "5jK7lQ9wE1rT3yU5iO7p")],
  "database URL password": ["postgres://admin:", join("hunte", "r2pass"), "@db.internal:5432/prod"],
  "MySQL URL password in .env": ["DATABASE_URL=mysql://root:", join("toor", "-Pa55"), "@10.0.0.5/app"],
  "Slack bot token": ["slack ", join("xoxb-", "2817364509123-2817364509456-", "Qw7Er9Ty2Ui4Op6As8Df0Gh")],
  "Slack user token": ["", join("xoxp-", "2817364509123-2817364509456-2817364509789-", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6")],
  "Slack webhook": ["", join("https://hooks.slack.com/services/", "T0A1B2C3D/B4E5F6G7H/", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2")],
  "GitHub fine-grained token": ["", join("github_pat_", "11ABCDEFG0aBcDeFgHiJkL_", "mNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPqRsTuVwXyZ012345678")],
  "Stripe live key": ["", join("sk_live_", "51HcXkLmN0pQrStUvWxYz012345")],
  "Stripe restricted key in .env": ["STRIPE_KEY=", join("rk_live_", "51HcXkLmN0pQrStUvWxYz9876")],
  "Google API key": ["", join("AIza", "SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY")],
  "OpenAI project key": ["", join("sk-proj-", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6lMn9oPq")],
  "npm token": ["", join("npm_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")],
  "token in .env": ["MY_SERVICE_TOKEN=", join("8f3b2c1d9e7a6b5c4d3e", "2f1a0b9c8d7e6f5a4b3c")],
  "password in JSON": ['{"db_password": "', join("Corr3ct-Ho", "rse-Battery"), '"}'],
  "basic auth header": ["Authorization: Basic ", join("YWRtaW46aHVudG", "VyMnBhc3N3b3Jk")],
  "high-entropy value with no name": ["the value is ", join("Q2xhdWRlQ29kZQ", "x7Pz9Rk2Lm5Nv8Tb3Yw6")],
  // Already covered before; kept so a change does not lose them.
  "AWS access key": ["", join("AKIA", "IOSFODNN7EXAMPLE")],
  "GitHub classic token": ["", join("ghp_", "R7xK2mQ9vL4nT8wB3cF6hJ1pS5dG0aZ2yE4u")],
  "JWT bearer": ["Authorization: Bearer ", join("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c")],
  "private key": [join("-----BEGIN ", "RSA PRIVATE KEY-----\n"), join("MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/", "ygWyF8PbnGy0AHB7MhgHcTz6sE2I2yPB"), join("\n-----END ", "RSA PRIVATE KEY-----")],
  "quoted passphrase with spaces": ['{"db_password": "', join("correct horse ", "battery staple"), '"}'],
  "quoted password with a comma": ['{"db_password":"', join("horse,", "battery"), '"}'],
  "short Basic header": ["Authorization: Basic ", join("dXNlcj", "pwYXNz")],
  "lowercase basic header": ["authorization: basic ", join("YWRtaW46aHVudG", "VyMnBhc3N3b3Jk")],
  "URL password with no user name": ["redis://:", join("hunte", "r2pass"), "@cache.internal:6379/0"],
  "Stripe webhook secret": ["", join("whsec_", "0123456789abcdef0123456789abcdef")],
  "AWS-shaped key with no name": ["key ", join("Zq4vR8tY/I6oP0aS3dF7", "+H1jK5lX9cV2bN6mQ8wE")],
  "44-character Base64 key with a slash": ["value ", join("Q7vN2bR9tL4xK8mP3zH6", "/cD1fJ5sA0wE4uY9oV2gT8==")],
  "lowercase password with underscores": ["db_password=", join("correct_horse_", "battery_staple")],
  "quoted lowercase password with underscores": ['db_password="', join("summer_20", "26_winter"), '"'],
  "password that starts with env-": ["DB_PASSWORD=", join("env-prod", "-hunter2")],
  "JSON password on the next line": ['{"db_password":\n"', join("hunte", "r2pass"), '"}'],
  "code password on the next line": ["const password =\n  \"", join("hunter", "2pass"), '";'],
  "YAML password on the next line": ["db:\n  password:\n    ", join("hunter2p", "ass-yaml"), "\n  host: db"],
  "short quoted password": ['db_password="', join("ro", "ot"), '"'],
  "short single-quoted password": ["password = '", join("12", "345"), "'"],
  "short bare password": ["password=", join("p4", "ss")],
  "bare password with a comma": ["DB_PASSWORD=", join("hunter,", "2pass;x")],
  "password that starts with config.": ["DB_PASSWORD=", join("config.", "hunter2")],
  "40-character key with a short middle segment": ["value ", join("Q7vN2bR9tL4xK8mP3zH6", "/cD/fJ5sA0wE4uY9oV2g")],
  "40-character key with word-like segments": ["value ", join("Ab7kLm9nQr2s/Tu4vWx6", "yZa8b/Cd0eFg1hIj3kMn")],
  "key after a leading slash": ["value /", join("wJalrXUtnrFEMI/K7MDE", "NG/bPxRfiCYEXAMPLEKE")],
  "password nested under a credentials key": ["credentials:\n  password: ", join("hunter", "2nested")],
  "YAML password with a comment that has a colon": ["password:\n  ", join("hunter2", "pass"), " # TODO: rotate"],
  "token under a quoted YAML key": ['credentials:\n  "token": ', join("abc123", "secretvalue")],
  "password after a variable assignment": ["token=$SESSION_TOKEN;password=", join("summer", "2026")],
  "password after an environment reference": ['const token=process.env.TOKEN,password="', join("hunter2", "pass"), '";'],
  "literal that starts with self.": ["DB_PASSWORD=", join("self.", "hunter2")],
  "password with a closing parenthesis": ["password=", join("ab)sum", "mer2026")],
  "password that starts with a closing parenthesis": ["password: ", join(")hun", "ter2")],
  "password that starts like a call": ["password: ", join("ab(cd", "ef12")],
  "key with grouped letters and digits": ["value ", join("abcdEFGH1234ijklMNOP", "5678qrstUVWX9012")],
  "quoted next-line password with a colon": ['password:\n  "', join("correct horse: ", "battery staple"), '"'],
  "password made of colons": ["DB_PASSWORD=", join("::::::::", "::::::::")],
  "password that ends with a colon": ["DB_PASSWORD=", join("tr", "ue:")],
  "UPPER_CASE password that ends with a colon": ["DB_PASSWORD=", join("MY_DB_", "PASS:")],
  "password after a reference in compact code": ['connect({token:process.env.TOKEN});connect({password:"', join("hunter2", "pass"), '"})'],
  "password that starts with a boolean and a separator": ["DB_PASSWORD=", join("true;hun", "ter2pass")],
  "password that starts with a boolean and a comma": ["password: ", join("true,hun", "ter2pass")],
  "password with assignment-like text after punctuation": ["DB_PASSWORD=", join("ab!cd=", "efgh5678")],
  "password with a slash and an equals sign": ["DB_PASSWORD=", join("abcd/efgh", "ijkl=")],
  "password with a colon and an equals sign": ["DB_PASSWORD=", join("ab:cd=", "efgh5678")],
  "password with command-like text": ["DB_PASSWORD=", join("!echo-", "2026")],
  "password that ends with a bracket nothing opened": ["DB_PASSWORD=", join("tr", "ue)")],
  "password with a single ampersand": ["DB_PASSWORD=", join("abcd&part=", "hunter2pass")],
  "password with a single pipe": ["DB_PASSWORD=", join("prefix|role=", "reader")],
  "password after a reference and a keyword-like word": ["password: $X;", join("return-hun", "ter2pass")],
  "short password after &&": ["token=$SESSION_TOKEN&&password=", join("1", "23")],
  "literal shell fallback": ["DB_PASSWORD=${DB_PASSWORD:-", join("hunter2", "pass"), "}"],
  "quoted password after a single pipe": ['password=x|token="', join("hunter2", "pass"), '"'],
  "quoted password after a single ampersand": ['token=$T&password="', join("hunter2", "pass"), '"'],
  "password that starts with an equals sign": ["DB_PASSWORD==", join("hunter2", "pass")],
  "password that looks like a type and brackets": ["DB_PASSWORD=", join("str", "):")],
  "password that looks like a type": ["DB_PASSWORD=", join("str", "ing")],
  "password after a reference and a keyword": ["password: $X;return;", join("hunter2", "pass")],
  "password after a reference and a call-like word": ["password: $X;a(", join("hunter2", "pass")],
  "single-quoted shell-like password": ["DB_PASSWORD='", join("${!NA", "ME}"), "'"],
  "JSON password that looks like an expansion": ['{"db_password": "', join("${1", "23}"), '"}'],
  "fallback with an unbraced multi-digit argument": ["DB_PASSWORD=${DB_PASSWORD:-", join("$12", "345"), "}"],
  "quoted password after a compact comparison": ['if(token==null&&password="', join("hunter2", "pass"), '")'],
  "equals-prefixed password after another binding": ["export APP_ENV=prod DB_PASSWORD==", join("hunter2", "pass")],
  "call-shaped password after a reference": ["DB_PASSWORD=$X;f(", join("hunter2", "pass)")],
  "type-named password after shell type": ["export type DB_PASSWORD=", join("str", "ing")],
  "password in a command substitution": ['DB_PASSWORD="$(printf ', join("hunter2", "pass"), ')"'],
  "JSON password shaped like a command substitution": ['{"db_password": "$(', join("hunter2", "pass"), ')"}'],
  "quoted password after a compact arrow": ['items.map(token=>password="', join("hunter2", "pass"), '")'],
  "equals-prefixed lower-case password at line start": ["db_password==", join("hunter2", "pass")],
  "equals-prefixed dotted password after a binding": ["java -Dapp=1 db.PASSWORD==", join("hunter2", "pass")],
  "equals-prefixed mixed-case token after a binding": ["env A=1 my-TOKEN==", join("hunter2", "pass")],
  "equals-prefixed dotted password in a command": ["run service.PASSWORD=>", join("hunter2", "pass")],
  "equals-prefixed password with a quoted name": ["'DB_PASSWORD'==", join("hunter2", "pass")],
  "equals-prefixed password with a quoted exported name": ['export "DB_PASSWORD"==', join("hunter2", "pass")],
  "equals-prefixed password in a -D flag at line start": ["  -Ddb.password==", join("hunter2", "pass")],
  "equals-prefixed password with a digit-prefixed name": ["app 1.password==", join("hunter2", "pass")],
  "YAML password with an upper-case command word": ["password: ;ECHO-", join("hunter2", "pass")],
  "password after a compact arrow that assigns": ['x=>token=>password="', join("hunter2", "pass"), '"'],
  "password in a URL query": ["https://h/x?db.Password==", join("hunter2", "pass"), "&a=1"],
  "password in a YAML flow list": ["environment: [db.PASSWORD==", join("hunter2", "pass"), "]"],
  "numeric password in a compact comparison": ["if (process.env.DB_PASSWORD==", join("1234", "5678"), ") return;"],
  "password in a compact comparison inside a call": ["(db.password==", join("hunter2", "pass"), ")"],
  "call-shaped YAML password": ["db:\n  password: ", join("hunter(", "2pass)"), "\n  host: x"],
  "equals-prefixed password that starts with a keyword": ["DB_PASSWORD==", join("true-hunter2", "pass")],
  "equals-prefixed password that starts with the name": ["DB_PASSWORD==", join("DB_PASSWORD-", "live2026")],
  "arrow body that starts with the name": ["token=>", join("token-hunter2", "pass")],
  "quoted password that holds a compact comparison": ['password="', join("abc", "def1 token==xyz"), '"'],
  "compact comparison with a quoted password after a credential name": ["const has_password = password==\"", join("hunter2", "pass"), '";'],
  "shell password with a quoted part and an equals tail": ['DB_PASSWORD="token"==', join("S3cr3t", "Value")],
  "multi-word YAML password": ["password: correct ", join("horse ", "battery")],
  "multi-word password after a compact comparison": ["DB_PASSWORD=token==abc ", join("hunter2", "pass")],
  "multi-word YAML password after a compact comparison": ["password: token==abc ", join("hunter2", "pass")],
  "password shaped like an exempt comparison": ["DB_PASSWORD=token==", join("nu", "ll")],
  "password shaped like an arrow member read": ["DB_PASSWORD=token=>token.", join("hunter2", "pass")],
  "password that ends with a compact operator": ["DB_PASSWORD=", join("token", "==")],
  "equals-prefixed password with a keyword and a brace": ["DB_PASSWORD==null}", join("hunter2", "pass")],
  "equals-prefixed password with an optional member read": ["token=>token?.", join("hunter2", "pass")],
  "second quoted password after a quoted tail": ['DB_PASSWORD="first"==x;API_TOKEN="', join("hunter2", "pass"), '"'],
  "quoted password after a reference on an object line": ['token: process.env.T, password: "', join("hunter2", "pass"), '"'],
  "next-line YAML passphrase": ["password:\n  true ", join("hunter2", "pass")],
  "YAML value with an assignment-like word": ['db_password: x y="', join("hunter2", "pass"), '"'],
  "YAML password with a compact comparison and a quoted part": ['password: token=="', join("hunter2", "pass"), '"'],
  "password after a placeholder on a YAML line": ['token: xxxx, password="', join("hunter2", "pass"), '"'],
  "aligned YAML passphrase": ["password:                 true ", join("hunter2", "pass")],
  "YAML passphrase with a semicolon": ["password: true; ", join("hunter2", "pass")],
  "YAML passphrase with a comma": ["db_password: correct, ", join("horse ", "battery")],
  "YAML value with a credential-like word": ['password: abc api_token="', join("hunter2", "pass"), '"'],
  "call-shaped YAML password with a comment": ["password: ", join("hunter(", "2pass)"), " # rotate"],
  "YAML password after a reference and an upper-case command word": ["password: $X;ECHO-", join("hunter2", "pass")],
  "YAML password after a boolean and an upper-case command word": ["password: true;ECHO;", join("hunter2", "pass")],
  "password with a brace and an upper-case command word": ["password={ECHO-", join("hunter2", "pass")],
  "key inside a path": ["/abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz/", join("Q2xhdWRlQ29kZQx7", "Pz9Rk2Lm5Nv8Tb3Yw6")],
  "quoted password after a placeholder and a comma": ['token: xxxx, password: "', join("hunter2", "pass"), '"'],
  "indented quoted password after a placeholder": ['  token: xxxx, password: "', join("hunter2", "pass"), '"'],
  "password inside a placeholder-led YAML value": ['token: xxxx"password=', join("hunter2", "pass"), '"'],
  "password inside a quoted placeholder-led value": ['token: "xxxx, password=', join("hunter2", "pass"), '"'],
  "password after a your- placeholder in one word": ["token: your-key;password=", join("hunter2", "pass")],
  "deeply indented YAML passphrase": [`${" ".repeat(80)}password: true `, join("hunter2", "pass")],
  "deeply indented YAML list passphrase": [`${"\t".repeat(70)}- password: true `, join("hunter2", "pass")],
  "password in a command substitution YAML value": ["password: $(printf password=", join("hunter2", "pass"), ")"],
  "password at the end of a command substitution": ["password: $(printf %s ", join("hunter2", "pass"), "=)"],
  "password in a command substitution with env": ["password: $(env PASSWORD=", join("hunter2", "pass"), " get_token)"],
  "password in a command substitution with no spaces": ["token: $(printf${IFS}password=", join("hunter2", "pass"), ")"],
  "password in an angle-bracket YAML value": ["token: <password: ", join("hunter2", "pass"), ">"],
  "password in an angle-bracket value with no spaces": ["token: <password:", join("hunter2", "pass"), ">"],
  "password after a redaction-like word": ["token: [REDACTED], password: ", join("hunter2", "pass")],
  "quoted password after a quoted placeholder with an assignment": ['token: "<x> password=', join("hunter2", "pass"), '"']
};

test("redaction removes every common secret shape before text leaves the machine", async () => {
  const { redactSecrets } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/sanitize.mjs")).href);
  const leaks = [];
  for (const [name, [before, secret, after = ""]] of Object.entries(SECRETS)) {
    const redacted = redactSecrets(`${before}${secret}${after}`);
    if (redacted.includes(secret)) leaks.push(`${name}: ${redacted}`);
    else assert.match(redacted, /\[REDACTED:[a-z-]+\]/, name);
  }
  assert.deepEqual(leaks, []);
});

test("redaction keeps ordinary coding text", async () => {
  const { redactSecrets } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/sanitize.mjs")).href);
  const ordinary = [
    "commit 9f2c4e1a7b3d5f6e8a0c2b4d6f8e0a1c3b5d7f9e fixed the build",
    "request id 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed",
    "see src/components/settings/AccountSettingsPanel.tsx line 42",
    "the password policy requires 12 characters and one digit",
    "clone https://github.com/hydra-db/hydradb-claude-code.git and run make check",
    "connect with postgres://localhost:5432/app_development",
    "const tokenizer = createTokenizer(); const author = 'Jonathan Smith';",
    "set HYDRADB_API_KEY in your shell, then run /hydradb:status",
    "useCallbackWithDependencyTrackingAndMemoizationSupport is a long name",
    "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU= is the integrity value",
    "INTEGRITY=sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
    "accessToken: string;",
    "const accessToken = process.env.OAUTH_ACCESS_TOKEN;",
    "const token = await getAccessToken(user);",
    "password: ${DB_PASSWORD}",
    "db_password: DB_PASSWORD_FROM_VAULT",
    "DB_PASSWORD=\nDB_HOST=db.internal",
    'const token = "if";',
    '"integrity": "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=="',
    "password:\n  DB_PASSWORD_FROM_VAULT",
    "see packages/SDKv2/GraphQLClient/HTTPFactory/handlers and frontend/GraphQLv2/HTTPClientFactory",
    "packages/CoreAPI/HTTPServer/ConfigV2 holds the server",
    "password:\n  algorithm: bcrypt\n  rounds: 12",
    "def connect(password: str, retries: int):",
    "  token: true",
    "PASSWORD=$DB_PASSWORD;export FOO=bar",
    "connect(password=$PW,retries=3)",
    "credentials=process.env['APP_CREDENTIALS']",
    "def connect(password: str):",
    'const password = getenv("DB_PASSWORD");',
    "connect(password=fetchPassword(user))",
    "credentials:\n  public key format: pem\n  default provider: vault",
    "see src/platform/clients/GraphQLv2/HTTPClientFactory.ts",
    "download https://cdn.example.com/releases/v2.3.1/MyAppInstaller-Setup-2.3.1-x64-Release.exe",
    "token: xxxx",
    "API_TOKEN=xxxx-xxxx-xxxx",
    "api_key: your-api-key-here",
    "password: ***",
    "token: ...",
    'api_key: "your api key"',
    "TOKEN=<your-token>",
    `${" ".repeat(80)}token: true`,
    `${" ".repeat(80)}password: \${DB_PASSWORD}`,
    "api_key: your api key here",
    "password: [REDACTED]"
  ];
  for (const text of ordinary) {
    assert.equal(redactSecrets(text), text);
  }
});

test("redaction keeps the references and code around a redacted value", async () => {
  const { redactSecrets } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/sanitize.mjs")).href);
  const secret = join("hunter2", "pass");
  const cases = [
    [`token=$SESSION_TOKEN;password=${secret}`, "token=$SESSION_TOKEN;[REDACTED:generic-secret]"],
    [`connect({token:process.env.TOKEN});connect({password:"${secret}"})`, "connect({token:process.env.TOKEN});connect({[REDACTED:generic-secret]})"],
    [`connect(password=${secret})`, "connect([REDACTED:generic-secret])"],
    [`DB_PASSWORD=${secret};export DEBUG=1`, "DB_PASSWORD=[REDACTED:secret-value];export DEBUG=1"],
    [`api_token: "${secret}"`, 'api_token: "[REDACTED:secret-value]"'],
    [`token=$X;password="${secret}"`, "token=$X;[REDACTED:generic-secret]"],
    [`token=$SESSION_TOKEN&&password="${secret}"`, "token=$SESSION_TOKEN&&[REDACTED:generic-secret]"],
    [`TOKEN=ab;PASSWORD='${secret}'`, "[REDACTED:generic-secret];[REDACTED:generic-secret]"],
    ["const t={token:process.env.T};return t", "const t={token:process.env.T};return t"],
    ["type Auth = {token:string};", "type Auth = {token:string};"],
    ["TOKEN=${TOKEN:-}", "TOKEN=${TOKEN:-}"],
    ["export API_TOKEN=${API_TOKEN:-$FALLBACK_TOKEN}", "export API_TOKEN=${API_TOKEN:-$FALLBACK_TOKEN}"],
    ["def f(password: str) -> bool:", "def f(password: str) -> bool:"],
    ["if (token === undefined) return;", "if (token === undefined) return;"],
    ['"credentials": {\n  "user": "app"\n}', '"credentials": {\n  "user": "app"\n}'],
    ["TOKEN=${TOKEN};echo ok", "TOKEN=${TOKEN};echo ok"],
    ["def connect(\n    password: str):", "def connect(\n    password: str):"],
    ["def f(password: Optional[str], retries: int):", "def f(password: Optional[str], retries: int):"],
    ["TOKEN=$(get_token)&& run", "TOKEN=$(get_token)&& run"],
    ["const t={token:process.env.T};if (t) use(t)", "const t={token:process.env.T};if (t) use(t)"],
    ["const t={token:process.env.T};return;", "const t={token:process.env.T};return;"],
    ['API_TOKEN="${API_TOKEN_FILE}"; DB_PASSWORD=${!PASSWORD_ENV}; TOKEN=${API_TOKEN:-$1}', 'API_TOKEN="${API_TOKEN_FILE}"; DB_PASSWORD=${!PASSWORD_ENV}; TOKEN=${API_TOKEN:-$1}'],
    ["if (token===undefined) return; items.map(token=>token.id);", "if (token===undefined) return; items.map(token=>token.id);"],
    ["type Token = string;", "type Token = string;"],
    ['DB_PASSWORD="$(cat /run/secrets/db_password)"', 'DB_PASSWORD="[REDACTED:secret-value]"'],
    ["type Token=string;", "type Token=string;"],
    ["namespace Auth { type Token = string; }", "namespace Auth { type Token = string; }"],
    ["const ok = (apiToken===undefined);", "const ok = (apiToken===undefined);"],
    ["$env:DB_PASSWORD=$pw;ECHO Ready", "$env:DB_PASSWORD=$pw;ECHO Ready"],
    ["if (process.env.API_TOKEN===undefined) return;", "if (process.env.API_TOKEN===undefined) return;"],
    ["const token=getToken(user,DONE);", "const token=getToken(user,DONE);"],
    ["if (token == null) return;", "if (token == null) return;"]
  ];
  for (const [text, expected] of cases) {
    assert.equal(redactSecrets(text), expected);
  }
});

test("redaction stays fast on long runs of name characters", async () => {
  const { redactSecrets } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/sanitize.mjs")).href);
  const started = Date.now();
  redactSecrets(`${"a-".repeat(100000)}\n${"x.".repeat(100000)}`);
  redactSecrets(`password=${"(".repeat(50000)}x${")".repeat(50000)}`);
  redactSecrets(`token=${"${".repeat(50000)}`);
  redactSecrets("f(password=hunter2pass); ".repeat(20000));
  redactSecrets(`{${'"token": null, '.repeat(20000)}}`);
  redactSecrets(`f(${"token=>".repeat(50000)}x)`);
  redactSecrets(`if(${"token==".repeat(50000)}null)`);
  redactSecrets(`${"x".repeat(200000)} token=>a token=>b token=>c`.repeat(5));
  redactSecrets("x token = string ".repeat(60000));
  redactSecrets(`password:${" ".repeat(64000)}x`);
  redactSecrets(`password:${" ".repeat(64000)}`);
  redactSecrets(`${" ".repeat(64000)}password: true x`);
  redactSecrets(`${" ".repeat(2000)}a.b.c.d.e.f.g.h.token: x\n`.repeat(200));
  redactSecrets(`${" ".repeat(64000)}${"token:".repeat(10000)}`);
  for (const sep of ["-", "_", " "]) redactSecrets(`password: your${sep}${`a${sep}`.repeat(5000)}!`);
  redactSecrets(`password: your-${"a-".repeat(40)}!`);
  assert.ok(Date.now() - started < 2000, `redaction took ${Date.now() - started} ms`);
});

test("a reply whose ignore marker redaction removes is still not saved", async () => {
  const dataDir = tempDir("marker-data");
  const workspace = tempDir("marker-ws");
  const env = {
    HYDRADB_API_KEY: "test-key",
    HYDRADB_DATABASE: "test-db",
    HYDRADB_BASE_URL: `http://127.0.0.1:${await closedPort()}`,
    CLAUDE_PLUGIN_DATA: dataDir
  };
  await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "m", prompt: "make me a throwaway service token" }) });
  await runHook("stop", {
    env,
    cwd: workspace,
    stdin: JSON.stringify({ session_id: "m", last_assistant_message: "Use SERVICE_TOKEN=hydra-ignore-4f9a2c71 for the test." })
  });
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(state.sessions.m.turns?.length ?? 0, 0);
});

test("workspace sync uploads a file again when redaction would now change its stored text", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const crypto = await import("node:crypto");
  const project = tempDir("resync");
  const content = `# Deploy\n\nSLACK_WEBHOOK=${join("https://hooks.slack.com/services/", "T0A1B2C3D/B4E5F6G7H/", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2")}\n`;
  const plain = "# Notes\n\nNothing secret here.\n";
  fs.writeFileSync(path.join(project, "deploy.md"), content);
  fs.writeFileSync(path.join(project, "notes.md"), plain);
  const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
  // Both files were synced by an older version, which tracked the digest of the file text.
  const tracked = (file, text) => ({ digest: sha(text.trim()), relPath: file, target: "memory", chunkCount: 1, syncedAt: "2026-11-01T00:00:00.000Z" });
  const state = {
    files: { [path.join(project, "deploy.md")]: tracked("deploy.md", content), [path.join(project, "notes.md")]: tracked("notes.md", plain) },
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };
  const uploaded = [];
  const accept = (key) => async (batch) => {
    uploaded.push(...(batch || []).map((item) => item.title || item.relPath || item[key]));
    return { acceptedIds: (batch || []).map((item) => item[key]).filter(Boolean), failedIds: [] };
  };
  await syncWorkspace({
    client: { tenantId: "db", subTenantId: "", addMemories: accept("source_id"), uploadKnowledge: accept("id"), deleteKnowledge: async () => {}, deleteMemories: async () => {} },
    config: {
      includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 25, maxMemoryCharsPerChunk: 1e6,
      maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
    },
    projectRoot: project,
    workspaceName: "resync",
    state
  });
  assert.equal(uploaded.length, 1, `uploaded: ${JSON.stringify(uploaded)}`);
  assert.match(JSON.stringify(uploaded), /deploy\.md/);
});

test("a sync that reaches its file limit defers the other files and deletes none of them", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const project = tempDir("limit");
  const files = ["a.md", "b.md", "c.md"];
  for (const file of files) fs.writeFileSync(path.join(project, file), `# ${file}\n\nnew text for ${file}\n`);
  const state = {
    files: Object.fromEntries(files.map((file) => [path.join(project, file), { digest: "old", relPath: file, target: "memory", chunkCount: 1 }])),
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };
  const deleted = [];
  let uploads = 0;
  await syncWorkspace({
    client: {
      tenantId: "db",
      subTenantId: "",
      addMemories: async (batch) => ((uploads += batch.length), { acceptedIds: batch.map((item) => item.source_id), failedIds: [] }),
      uploadKnowledge: async () => ({ acceptedIds: [], failedIds: [] }),
      deleteKnowledge: async (ids) => (deleted.push(...ids), { deletedIds: ids, failedIds: [] }),
      deleteMemories: async (ids) => (deleted.push(...ids), { deletedIds: ids, failedIds: [] })
    },
    config: {
      includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 1, maxMemoryCharsPerChunk: 1e6,
      maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
    },
    projectRoot: project,
    workspaceName: "limit",
    state
  });
  assert.equal(uploads, 1);
  assert.deepEqual(deleted, []);
  assert.equal(Object.keys(state.files).length, 3);
});

test("a full sync still removes a file that became ineligible after its batch was full", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const project = tempDir("limit-ineligible");
  fs.writeFileSync(path.join(project, "a.md"), "# a\n\nnew text\n");
  fs.writeFileSync(path.join(project, "b.md"), "# b\n\nnew text\n");
  fs.writeFileSync(path.join(project, "c.md"), "");
  const state = {
    files: Object.fromEntries(["a.md", "b.md", "c.md"].map((file) => [path.join(project, file), { digest: "old", relPath: file, target: "memory", chunkCount: 1 }])),
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };
  const deleted = [];
  await syncWorkspace({
    client: {
      tenantId: "db",
      subTenantId: "",
      addMemories: async (batch) => ({ acceptedIds: batch.map((item) => item.source_id), failedIds: [] }),
      uploadKnowledge: async () => ({ acceptedIds: [], failedIds: [] }),
      deleteKnowledge: async (ids) => (deleted.push(...ids), { deletedIds: ids, failedIds: [] }),
      deleteMemories: async (ids) => (deleted.push(...ids), { deletedIds: ids, failedIds: [] })
    },
    config: {
      includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 1, maxMemoryCharsPerChunk: 1e6,
      maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
    },
    projectRoot: project,
    workspaceName: "limit-ineligible",
    state
  });
  assert.equal(deleted.length, 1, `deleted: ${JSON.stringify(deleted)}`);
  assert.ok(state.files[path.join(project, "b.md")], "the deferred file stays tracked");
  assert.equal(state.files[path.join(project, "c.md")], undefined, "the emptied file is removed");
});

// ---- configuration from the environment only -----------------------------------------------

test("HYDRADB_API_KEY and HYDRADB_DATABASE alone configure the plugin", async () => {
  const workspace = tempDir("env-ws");
  const result = await runHook("session-start", {
    cwd: workspace,
    env: { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", CLAUDE_PLUGIN_DATA: tempDir("env-data") }
  });
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(context, /not configured/);
  assert.match(context, /HydraDB is active/);
});

test("the not-configured message names HYDRADB_DATABASE, not the deprecated name", async () => {
  const result = await runHook("session-start", { cwd: tempDir("unset-ws"), env: { CLAUDE_PLUGIN_DATA: tempDir("unset-data") } });
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /not configured/);
  assert.match(context, /HYDRADB_DATABASE/);
  assert.doesNotMatch(context, /HYDRADB_TENANT_ID/);
});

// ---- no API key: hosted first, then local dev mode ----------------------------------------

const NO_KEY_CHOICE = [
  "No API key configured. Choose one option:",
  "1. Hosted HydraDB (recommended):",
  "No account: npx -y @hydradb/setup@latest init -y --agent claude-code --claimable --email <address>",
  "Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days.",
  "With an account: get an API key at https://dashboard.hydradb.com/keys",
  "Then restart Claude Code. No account: setup writes .hydradb-plugin.local.json, which this plugin reads. With a key: set HYDRADB_API_KEY and HYDRADB_DATABASE, or add .hydradb-plugin.json to the workspace.",
  "2. Local dev mode (free, no account):",
  'pip install "selfgraph[mcp,kuzu]" && selfgraph install'
];

function assertNoKeyChoice(text) {
  const lines = text.split("\n").map((line) => line.trim());
  const at = NO_KEY_CHOICE.map((want) => lines.indexOf(want));
  assert.ok(!at.includes(-1), `missing a line in:\n${text}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "hosted comes before local");
}

test("with no API key, session start, query and doctor print the hosted-first setup choice", async () => {
  const cwd = tempDir("nokey-ws");
  const env = { CLAUDE_PLUGIN_DATA: tempDir("nokey-data") };

  const start = await runHook("session-start", { cwd, env });
  assertNoKeyChoice(JSON.parse(start.stdout).hookSpecificOutput.additionalContext);

  const query = await runHook("query", { cwd, env, args: ["deploy steps"] });
  assert.equal(query.code, 1);
  assertNoKeyChoice(query.stderr);

  const doctor = await runHook("doctor", { cwd, env });
  assert.equal(doctor.code, 0);
  assertNoKeyChoice(doctor.stdout);

  const doctorJson = await runHook("doctor", { cwd, env, args: ["--json"] });
  assertNoKeyChoice(JSON.parse(doctorJson.stdout).nextSteps);
});

test("with an API key but no database, the short not-configured message stays", async () => {
  const cwd = tempDir("keyonly-ws");
  const env = { HYDRADB_API_KEY: "test-key", CLAUDE_PLUGIN_DATA: tempDir("keyonly-data") };

  const start = await runHook("session-start", { cwd, env });
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /Set HYDRADB_API_KEY and HYDRADB_DATABASE, or add one of/);
  assert.doesNotMatch(context, /Choose one option/);

  const query = await runHook("query", { cwd, env, args: ["deploy steps"] });
  assert.equal(query.stderr.trim(), "HydraDB is not configured");

  const doctorJson = await runHook("doctor", { cwd, env, args: ["--json"] });
  assert.equal(JSON.parse(doctorJson.stdout).nextSteps, undefined);
});

test("the no-key choice names no later migration command", async () => {
  const { noApiKeyMessage } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "config.mjs")).href);
  assert.doesNotMatch(noApiKeyMessage(), /A later release/);
});

// ---- bootstrap ---------------------------------------------------------------------------

test("bootstrap points at a config file the plugin reads, and leaves the home folder alone", () => {
  // A folder name with a space, a quote and a command substitution must be printed as plain text.
  const checkout = path.join(tempDir("bootstrap"), "it's a $(touch injected) checkout");
  fs.cpSync(ROOT, checkout, { recursive: true, filter: (source) => !/[/\\](node_modules|\.git)$/.test(source) });
  // npm install and npm run check are not part of what is tested here.
  const bin = tempDir("bootstrap-bin");
  fs.writeFileSync(path.join(bin, "npm"), "#!/usr/bin/env bash\n[ \"$1\" = -v ] && echo 10.0.0\nexit 0\n", { mode: 0o755 });
  const home = tempDir("bootstrap-home");
  const env = { ...CLEAN_ENV, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  delete env.CLAUDE_PLUGIN_DATA;
  delete env.CLAUDE_PLUGIN_ROOT;
  // A config.json from an earlier run that others can read.
  fs.writeFileSync(path.join(checkout, "config.json"), fs.readFileSync(path.join(checkout, "config.example.json")), { mode: 0o644 });
  const output = execFileSync("bash", [path.join(checkout, "scripts", "bootstrap.sh")], { cwd: checkout, env, encoding: "utf8" });

  const line = /^\s*(export HYDRADB_PLUGIN_CONFIG=.*)$/m.exec(output);
  assert.ok(line, `bootstrap must print the HYDRADB_PLUGIN_CONFIG line:\n${output}`);
  const shellCwd = tempDir("bootstrap-paste");
  const configPath = execFileSync("bash", ["-c", `${line[1]}; printf %s "$HYDRADB_PLUGIN_CONFIG"`], { cwd: shellCwd, encoding: "utf8" });
  assert.equal(configPath, path.join(checkout, "config.json"), "pasting the line sets the exact path");
  assert.deepEqual(fs.readdirSync(shellCwd), [], "pasting the line runs nothing");
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, "only the owner can read the config file");
  assert.deepEqual(fs.readdirSync(home), [], "bootstrap must not write into the home folder");

  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, apiKey: "test-key", tenantId: "test-db" }));
  const status = JSON.parse(
    execFileSync(process.execPath, [path.join(checkout, "scripts", "plugin.mjs"), "doctor", "--json"], {
      cwd: tempDir("bootstrap-ws"),
      env: { ...CLEAN_ENV, HOME: home, HYDRADB_PLUGIN_CONFIG: configPath },
      encoding: "utf8"
    })
  );
  assert.equal(status.configured, true, JSON.stringify(status.errors));
  assert.ok(status.configSources.includes(configPath));
});

// ---- billing refusals (402 PLAN_LIMITED / DAILY_*) ------------------------------------------

const UPGRADE_URL = "https://app.hydradb.com/upgrade?ws=test";

/** The API's 402 body for a refusal: the fields ride in `detail`. */
function refusalBody(code, fields) {
  return {
    success: false,
    data: null,
    error: { code, message: "server wording" },
    meta: { request_id: "req-1", api_version: "2" },
    detail: { success: false, message: "server wording", error_code: code, upgrade_url: UPGRADE_URL, ...fields }
  };
}
const PLAN_LIMITED = refusalBody("PLAN_LIMITED", { state: "limited", reason: "credit_expired" });
const dailyReads = (resetsAt) =>
  refusalBody("DAILY_READ_LIMIT", { state: "limited", counter: "reads", limit: 100, used: 100, resets_at: resetsAt });
const PLAN_MESSAGE = `Your HydraDB workspace is read-only until you add a plan: ${UPGRADE_URL}`;

/** A fake API that answers every request with `answer(req)` and counts requests per route. */
async function billingServer(answer) {
  const http = await import("node:http");
  const calls = { query: 0, ingest: 0, other: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const route = /ingest/.test(req.url) ? "ingest" : /query/.test(req.url) ? "query" : "other";
      calls[route] += 1;
      const ids = [...new Set([...Buffer.concat(chunks).toString("utf8").matchAll(/(?:claude-turn|claude-session|manual-memory):[\w.:-]+/g)].map((m) => m[0]))];
      const [status, body, delayMs = 0] = answer(route, ids, req);
      setTimeout(() => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      }, delayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const wrapperModule = () => import(pathToFileURL(path.join(ROOT, "scripts/lib/hydra/index.mjs")).href);
const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a 402 PLAN_LIMITED is sent once, never retried, and reads as one plain message", async () => {
  const { createHydraWrapper, HydraBillingError } = await wrapperModule();
  let calls = 0;
  const changes = [];
  const wrapper = createHydraWrapper({
    apiKey: "test-api-key-billing",
    tenantId: "db",
    baseUrl: "http://127.0.0.1:9",
    fetch: async () => {
      calls += 1;
      return jsonResponse(402, PLAN_LIMITED);
    },
    onBillingChange: (blocks, fresh) => changes.push({ blocks, fresh })
  });
  const error = await wrapper.context.ingest({ kind: "memory", memories: "[]" }).catch((caught) => caught);
  assert.ok(error instanceof HydraBillingError);
  assert.equal(error.message, PLAN_MESSAGE);
  assert.equal(error.upgradeUrl, UPGRADE_URL);
  assert.equal(calls, 1, "the refused call is not retried");
  await assert.rejects(wrapper.context.ingest({ kind: "memory", memories: "[]" }), { message: PLAN_MESSAGE });
  assert.equal(calls, 1, "a later write in the same run is not sent");
  assert.equal(changes.length, 1);
  assert.equal(changes[0].blocks.write.code, "PLAN_LIMITED");
  assert.equal(changes[0].blocks.read, undefined, "a refused write leaves reads allowed");
});

test("the old FREE_PLAN_DEPRECATED 402 is handled like PLAN_LIMITED", async () => {
  const { parseBillingRefusal } = await wrapperModule();
  const refusal = parseBillingRefusal(402, { error: { code: "FREE_PLAN_DEPRECATED" }, detail: { upgrade_url: UPGRADE_URL } });
  assert.equal(refusal.message, PLAN_MESSAGE);
  assert.equal(refusal.resetsAt, null);
  assert.equal(parseBillingRefusal(402, { error: { code: "SOMETHING_ELSE" } }), null);
  assert.equal(parseBillingRefusal(429, PLAN_LIMITED), null);
});

test("a daily limit pauses background calls until resets_at, then they run again", async () => {
  const { createHydraWrapper, HydraBillingError } = await wrapperModule();
  const resetsAt = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  let calls = 0;
  let kept;
  const first = createHydraWrapper({
    apiKey: "test-api-key-billing",
    tenantId: "db",
    baseUrl: "http://127.0.0.1:9",
    skipWhileBlocked: true,
    fetch: async () => {
      calls += 1;
      return jsonResponse(402, dailyReads(resetsAt));
    },
    onBillingChange: (blocks) => {
      kept = blocks;
    }
  });
  const error = await first.context.query({ query: "q" }).catch((caught) => caught);
  assert.ok(error instanceof HydraBillingError);
  assert.equal(error.message, `Daily reads limit reached (100/100); resets at ${resetsAt}`);
  assert.equal(error.resetsAt, resetsAt);
  assert.equal(kept.read.until, new Date(resetsAt).toISOString());

  // The next hook is a new process that starts from the kept refusal.
  const ok = async () => {
    calls += 1;
    return jsonResponse(200, { success: true, data: { chunks: [] }, meta: {} });
  };
  const next = createHydraWrapper({ apiKey: "test-api-key-billing", tenantId: "db", baseUrl: "http://127.0.0.1:9", skipWhileBlocked: true, billingBlocks: kept, fetch: ok });
  await assert.rejects(next.context.query({ query: "q" }), (caught) => caught.skipped === true);
  assert.equal(calls, 1, "no call before resets_at");

  const past = { read: { ...kept.read, until: new Date(Date.now() - 1000).toISOString() } };
  let cleared;
  const later = createHydraWrapper({
    apiKey: "test-api-key-billing",
    tenantId: "db",
    baseUrl: "http://127.0.0.1:9",
    skipWhileBlocked: true,
    billingBlocks: past,
    fetch: ok,
    onBillingChange: (blocks) => {
      cleared = blocks;
    }
  });
  await later.context.query({ query: "q" });
  assert.equal(calls, 2, "after resets_at the call is sent");
  assert.deepEqual(cleared, {}, "a success clears the refusal");
});

test("a capture refused with 402 PLAN_LIMITED is dropped, and later hooks stop calling the API", async () => {
  const api = await billingServer((route) => (route === "query" ? [200, { success: true, data: { chunks: [] }, meta: {} }] : [402, PLAN_LIMITED]));
  const dataDir = tempDir("plan-limited-data");
  const workspace = tempDir("plan-limited-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: "turn", CLAUDE_PLUGIN_DATA: dataDir };
  const turn = async (n) => {
    await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", prompt: `which queue does service ${n} read from?` }) });
    return runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", last_assistant_message: `Service ${n} reads from the orders queue.` }) });
  };
  try {
    const first = await turn(1);
    assert.equal(first.code, 0);
    assert.equal(api.calls.ingest, 1, "the refused capture is sent once");
    assert.equal(first.stderr.trim(), `[hydradb] ${PLAN_MESSAGE}`);
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
    assert.deepEqual(state.sessions.s.pendingCaptures, [], "the refused turn is not queued for retry");
    assert.equal(Object.values(state.billing)[0].write.code, "PLAN_LIMITED");

    const second = await turn(2);
    assert.equal(second.code, 0);
    assert.equal(api.calls.ingest, 1, "the next stop does not call the API");
    assert.equal(second.stderr, "", "the refusal is reported once, not per hook");
    assert.equal(api.calls.query, 2, "recall still runs: a limited workspace can read");
  } finally {
    api.close();
  }
});

const ITEM_TEXT = "This document needs about $3.10 of starter credit and $1.20 is left. Upgrade to add it: https://app.hydradb.com/upgrade";

test("an ingest item refused with PLAN_LIMITED is dropped, and later captures are still sent", async () => {
  const api = await billingServer((route, ids) =>
    route === "query"
      ? [200, { success: true, data: { chunks: [] }, meta: {} }]
      : [200, { success: false, data: { success: false, results: ids.map((id) => ({ id, status: "failed", error: ITEM_TEXT, error_code: "PLAN_LIMITED" })) }, meta: {} }]
  );
  const dataDir = tempDir("item-limited-data");
  const workspace = tempDir("item-limited-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: "turn", CLAUDE_PLUGIN_DATA: dataDir };
  const turn = async (n) => {
    await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", prompt: `which queue does service ${n} read from?` }) });
    return runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", last_assistant_message: `Service ${n} reads from the orders queue.` }) });
  };
  try {
    await turn(1);
    await turn(2);
    assert.equal(api.calls.ingest, 2, "one refused item does not stop the next capture, and is not sent again");
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
    assert.deepEqual(state.sessions.s.pendingCaptures, [], "refused turns are not queued for retry");
    assert.equal(state.billing, undefined, "an item refusal does not block the workspace");
  } finally {
    api.close();
  }
});

test("a note refused item by item fails with the server's own text", async () => {
  const api = await billingServer((route, ids) => [
    200,
    { success: false, data: { success: false, results: ids.map((id) => ({ id, status: "failed", error: ITEM_TEXT, error_code: "PLAN_LIMITED" })) }, meta: {} }
  ]);
  try {
    const result = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [PLUGIN, "ingest", "--note", "the orders service reads from the orders queue"],
        {
          cwd: tempDir("note-limited-ws"),
          env: { ...CLEAN_ENV, HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, CLAUDE_PLUGIN_DATA: tempDir("note-limited-data") }
        },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })
      );
    });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${ITEM_TEXT}\n`);
    assert.equal(api.calls.ingest, 1);
  } finally {
    api.close();
  }
});

test("classifyIngestion names the items refused with PLAN_LIMITED and their text", async () => {
  const { classifyIngestion } = await wrapperModule();
  const result = classifyIngestion(["a", "b"], {
    results: [
      { id: "a", status: "queued" },
      { id: "b", status: "failed", error: ITEM_TEXT, error_code: "PLAN_LIMITED" }
    ]
  });
  assert.deepEqual(result.acceptedIds, ["a"]);
  assert.deepEqual(result.failedIds, ["b"]);
  assert.deepEqual(result.refused, [{ id: "b", message: ITEM_TEXT }]);
});

test("a sync keeps sending after a file is refused with PLAN_LIMITED, and does not send that file again", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const project = tempDir("item-sync");
  fs.writeFileSync(path.join(project, "big.md"), "# big\n\nthe big document\n");
  fs.writeFileSync(path.join(project, "small.md"), "# small\n\nthe small document\n");
  const state = { files: {}, sessions: {}, lastSessionId: "", lastRecall: null };
  const sent = [];
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => {
      const ids = batch.map((item) => item.source_id);
      sent.push(...batch.map((item) => item.title || item.text));
      const refused = batch.filter((item) => /big/.test(item.text)).map((item) => item.source_id);
      return { acceptedIds: ids.filter((id) => !refused.includes(id)), failedIds: refused, refused: refused.map((id) => ({ id, message: ITEM_TEXT })) };
    },
    uploadKnowledge: async () => ({ acceptedIds: [], failedIds: [] }),
    deleteKnowledge: async (ids) => ({ deletedIds: ids, failedIds: [] }),
    deleteMemories: async (ids) => ({ deletedIds: ids, failedIds: [] })
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 10, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  const first = await syncWorkspace({ client, config, projectRoot: project, workspaceName: "item-sync", state });
  assert.equal(sent.length, 2);
  assert.ok(state.files[path.join(project, "small.md")], "the file that fits is stored");
  assert.ok(!state.files[path.join(project, "big.md")]);
  assert.deepEqual(first.errors, [`big.md: ${ITEM_TEXT}`], "the server's own text, not a retry note");

  const second = await syncWorkspace({ client, config, projectRoot: project, workspaceName: "item-sync", state });
  assert.equal(sent.length, 2, "the refused file is not sent again while it is unchanged");
  assert.deepEqual(second.errors, []);

  fs.writeFileSync(path.join(project, "big.md"), "# trimmed\n\nnow shorter\n");
  await syncWorkspace({ client, config, projectRoot: project, workspaceName: "item-sync", state });
  assert.equal(sent.length, 3, "an edit tries the file again");
  assert.ok(state.files[path.join(project, "big.md")]);
  assert.deepEqual(state.refusedFiles, {});
});

test("recall that hits the daily read limit says so once, then pauses until it resets", async () => {
  const resetsAt = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const api = await billingServer(() => [402, dailyReads(resetsAt)]);
  const dataDir = tempDir("daily-data");
  const workspace = tempDir("daily-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_SEARCH_MODE: "both", CLAUDE_PLUGIN_DATA: dataDir };
  const prompt = (text) => runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "d", prompt: text }) });
  try {
    const first = await prompt("what database does the billing service use?");
    assert.equal(first.code, 0);
    const message = `Daily reads limit reached (100/100); resets at ${resetsAt}`;
    const context = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
    assert.ok(context.includes(`recall was unavailable (${message})`), context);
    assert.equal(api.calls.query, 2);

    const second = await prompt("and which queue does it read from?");
    assert.equal(second.code, 0);
    assert.equal(api.calls.query, 2, "no recall is sent before the limit resets");
    assert.equal(second.stdout, "", "the refusal is not repeated on every prompt");
  } finally {
    api.close();
  }
});

test("the query command fails with the refusal's message alone", async () => {
  const api = await billingServer(() => [402, PLAN_LIMITED]);
  try {
    const result = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [PLUGIN, "query", "which", "queue?"],
        {
          cwd: tempDir("query-limited-ws"),
          env: { ...CLEAN_ENV, HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, CLAUDE_PLUGIN_DATA: tempDir("query-limited-data") }
        },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })
      );
    });
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${PLAN_MESSAGE}\n`, "one line, no stack trace");
    assert.equal(result.stdout, "");
    assert.equal(api.calls.query, 1);
  } finally {
    api.close();
  }
});

test("a file sync refused with 402 PLAN_LIMITED keeps the edit queued and the next edit makes no call", async () => {
  const { takePendingSyncPaths } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/state.mjs")).href);
  const api = await billingServer(() => [402, PLAN_LIMITED]);
  const dataDir = tempDir("sync-limited-data");
  const workspace = tempDir("sync-limited-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, CLAUDE_PLUGIN_DATA: dataDir };
  const edit = (name) => {
    const file = path.join(workspace, name);
    fs.writeFileSync(file, `# ${name}\n\nThe orders service reads from the orders queue.\n`);
    return runHook("post-tool-use", { env, cwd: workspace, stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: file } }) });
  };
  try {
    const first = await edit("a.md");
    assert.equal(first.code, 0, "a refused sync is not a hook failure");
    assert.equal(first.stderr.trim(), `[hydradb] ${PLAN_MESSAGE}`);
    const sent = api.calls.ingest + api.calls.other;
    assert.equal(api.calls.ingest, 1);

    const second = await edit("b.md");
    assert.equal(second.code, 0);
    assert.equal(second.stderr, "");
    assert.equal(api.calls.ingest + api.calls.other, sent, "no call while writes are refused");
    const queued = (await takePendingSyncPaths(dataDir, workspace)).map((file) => path.basename(file)).sort();
    assert.deepEqual(queued, ["a.md", "b.md"], "both edits wait for the first sync after the workspace pays");
  } finally {
    api.close();
  }
});

// ---- review follow-ups (PR #35) -------------------------------------------------------------

const OK_QUERY = [200, { success: true, data: { chunks: [] }, meta: {} }];
const okIngest = (ids) => [200, { success: true, data: { success: true, results: ids.map((id) => ({ id, status: "queued" })) }, meta: {} }];
const itemRefused = (ids) => [200, { success: false, data: { success: false, results: ids.map((id) => ({ id, status: "failed", error: ITEM_TEXT, error_code: "PLAN_LIMITED" })) }, meta: {} }];
const readState = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));

test("a recall that succeeds next to one refused for the daily limit does not clear that refusal", async () => {
  const { createHydraWrapper } = await wrapperModule();
  const resetsAt = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  let calls = 0;
  const wrapper = createHydraWrapper({
    apiKey: "test-api-key-billing",
    tenantId: "db",
    baseUrl: "http://127.0.0.1:9",
    skipWhileBlocked: true,
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(402, dailyReads(resetsAt));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      return jsonResponse(200, { success: true, data: { chunks: [] }, meta: {} });
    }
  });
  const settled = await Promise.allSettled([wrapper.context.query({ query: "memory" }), wrapper.context.query({ query: "knowledge" })]);
  assert.deepEqual(settled.map((entry) => entry.status), ["rejected", "fulfilled"]);
  assert.equal(wrapper.billingBlock("read")?.code, "DAILY_READ_LIMIT", "the sibling's success leaves the refusal in place");
});

test("an automatic save refused item by item reports the server's text once, as a turn or a session", async () => {
  const api = await billingServer((route, ids) => (route === "query" ? OK_QUERY : itemRefused(ids)));
  try {
    for (const captureMode of ["turn", "session-upsert"]) {
      const dataDir = tempDir(`item-report-${captureMode}`);
      const workspace = tempDir(`item-report-ws-${captureMode}`);
      const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: captureMode, CLAUDE_PLUGIN_DATA: dataDir };
      await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", prompt: "which queue does the orders service read from?" }) });
      const stop = await runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", last_assistant_message: "The orders service reads from the orders queue." }) });
      assert.equal(stop.code, 0);
      assert.equal(stop.stderr, `[hydradb] ${ITEM_TEXT}\n`, `${captureMode}: the refusal is reported once`);
      assert.equal(readState(dataDir).billing, undefined, `${captureMode}: the workspace is not blocked`);
    }
  } finally {
    api.close();
  }
});

test("a refusal for one workspace does not stop saves for another that shares the data folder", async () => {
  const api = await billingServer((route, ids, req) =>
    route === "query" ? OK_QUERY : /refused-key/.test(req.headers.authorization || "") ? [402, PLAN_LIMITED] : okIngest(ids)
  );
  const dataDir = tempDir("two-workspaces-data");
  const turn = async (key, n) => {
    const workspace = tempDir(`two-workspaces-${key}`);
    const env = { HYDRADB_API_KEY: key, HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: "turn", CLAUDE_PLUGIN_DATA: dataDir };
    await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: `s-${n}`, prompt: `which queue does service ${n} read from?` }) });
    return runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: `s-${n}`, last_assistant_message: `Service ${n} reads from queue ${n}.` }) });
  };
  try {
    await turn("refused-key", 1);
    assert.equal(api.calls.ingest, 1);
    await turn("paid-key", 2);
    assert.equal(api.calls.ingest, 2, "the paid workspace still saves");
    await turn("refused-key", 3);
    assert.equal(api.calls.ingest, 2, "the refused workspace still does not");
    const raw = fs.readFileSync(path.join(dataDir, "state.json"), "utf8");
    assert.ok(!raw.includes("refused-key") && !raw.includes("paid-key"), "no key is written to state.json");
  } finally {
    api.close();
  }
});

test("refusals recorded by overlapping hooks are both kept", async () => {
  const resetsAt = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  let refuse = false;
  const api = await billingServer((route) => {
    if (!refuse) return OK_QUERY;
    return route === "query" ? [402, dailyReads(resetsAt), 400] : [402, PLAN_LIMITED, 400];
  });
  const dataDir = tempDir("overlap-data");
  const workspace = tempDir("overlap-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: "turn", CLAUDE_PLUGIN_DATA: dataDir };
  try {
    await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "one", prompt: "which queue does the orders service read from?" }) });
    refuse = true;
    // Both start from a state with no refusal; one gets a read refusal, the other a write one.
    await Promise.all([
      runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "two", prompt: "and which one does billing read from?" }) }),
      runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "one", last_assistant_message: "The orders service reads from the orders queue." }) })
    ]);
    const blocks = Object.values(readState(dataDir).billing)[0];
    assert.equal(blocks.read?.code, "DAILY_READ_LIMIT");
    assert.equal(blocks.write?.code, "PLAN_LIMITED");
  } finally {
    api.close();
  }
});

test("a 402 in a later batch keeps what earlier batches got back, so a refused file is not sent again", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const { HydraBillingError, planRefusal } = await wrapperModule();
  const project = tempDir("later-402");
  const names = ["a-big.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
  for (const name of names) fs.writeFileSync(path.join(project, name), `# ${name}\n\ntext of ${name}\n`);
  const state = { files: {}, sessions: {}, lastSessionId: "", lastRecall: null };
  const sent = [];
  let batches = 0;
  let refuseAll = true;
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async () => ({ acceptedIds: [], failedIds: [] }),
    uploadKnowledge: async (batch) => {
      batches += 1;
      if (refuseAll && batches === 2) throw new HydraBillingError(planRefusal());
      sent.push(...batch.map((item) => item.title));
      const refused = batch.filter((item) => /big/.test(item.title)).map((item) => item.id);
      return { acceptedIds: batch.map((item) => item.id).filter((id) => !refused.includes(id)), failedIds: refused, refused: refused.map((id) => ({ id, message: ITEM_TEXT })) };
    },
    deleteKnowledge: async (ids) => ({ deletedIds: ids, failedIds: [] }),
    deleteMemories: async (ids) => ({ deletedIds: ids, failedIds: [] })
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 10, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "knowledge", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  await assert.rejects(syncWorkspace({ client, config, projectRoot: project, workspaceName: "later-402", state }), HydraBillingError);
  assert.equal(sent.length, 5);
  assert.equal(Object.keys(state.files).length, 4, "the files the first batch stored are recorded");
  assert.ok(state.refusedFiles?.[path.join(project, "a-big.md")], "the refused file is remembered");

  refuseAll = false;
  sent.length = 0;
  await syncWorkspace({ client, config, projectRoot: project, workspaceName: "later-402", state });
  assert.deepEqual(sent, ["f.md"], "only the file the 402 stopped is sent again");
});

test("a 402 after a file shrank or changed target queues its superseded chunks, and they are deleted after", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const { HydraBillingError, planRefusal } = await wrapperModule();
  const project = tempDir("superseded");
  const block = (n) => `block number ${n} of the text...`;
  // 30-character blocks under a 40-character chunk limit: one chunk per block.
  fs.writeFileSync(path.join(project, "shrunk.md"), [1, 2].map(block).join("\n\n"));
  fs.writeFileSync(path.join(project, "moved.md"), block(1));
  fs.writeFileSync(path.join(project, "kb.md"), [1, 2, 3, 4, 5].map(block).join("\n\n"));
  const state = {
    files: {
      [path.join(project, "shrunk.md")]: { digest: "old", relPath: "shrunk.md", target: "memory", chunkCount: 3 },
      [path.join(project, "moved.md")]: { digest: "old", relPath: "moved.md", target: "knowledge", chunkCount: 1 }
    },
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };
  const sentMemory = [];
  const deleted = { memory: [], knowledge: [] };
  let refuse = true;
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => {
      sentMemory.push(...batch.map((item) => item.source_id));
      return { acceptedIds: batch.map((item) => item.source_id), failedIds: [] };
    },
    uploadKnowledge: async (batch) => {
      if (refuse) throw new HydraBillingError(planRefusal());
      return { acceptedIds: batch.map((item) => item.id), failedIds: [] };
    },
    deleteKnowledge: async (ids) => (deleted.knowledge.push(...ids), { deletedIds: ids, failedIds: [] }),
    deleteMemories: async (ids) => (deleted.memory.push(...ids), { deletedIds: ids, failedIds: [] })
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 10, maxMemoryCharsPerChunk: 40,
    maxMemoryChunksPerFile: 3, ingestionMode: "hybrid", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  await assert.rejects(syncWorkspace({ client, config, projectRoot: project, workspaceName: "superseded", state }), HydraBillingError);
  const shrunkBase = sentMemory.find((id) => id.endsWith(":chunk:1")).replace(/:chunk:1$/, "");
  const movedId = sentMemory.find((id) => !id.includes(":chunk:"));
  assert.equal(state.files[path.join(project, "shrunk.md")].chunkCount, 2, "the upload that succeeded is recorded");
  assert.deepEqual(deleted, { memory: [], knowledge: [] }, "no delete is sent while writes are refused");
  assert.deepEqual(state.pendingDeletes.memory, [`${shrunkBase}:chunk:3`], "the obsolete third chunk is queued");
  assert.deepEqual(state.pendingDeletes.knowledge, [movedId], "the knowledge copy of a file now kept as memory is queued");

  refuse = false;
  await syncWorkspace({ client, config, projectRoot: project, workspaceName: "superseded", state });
  assert.deepEqual(deleted.memory, [`${shrunkBase}:chunk:3`]);
  assert.deepEqual(deleted.knowledge, [movedId]);
  assert.deepEqual(state.pendingDeletes, { memory: [], knowledge: [] });
});

// A fake API that stores what is ingested and forgets what is deleted, so a test can see what stays searchable.
async function storingServer() {
  const http = await import("node:http");
  const store = new Set();
  const calls = { ingest: 0, delete: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const ids = [...new Set([...Buffer.concat(chunks).toString("utf8").matchAll(/claude-file:[0-9a-f]+(?::chunk:\d+)?/g)].map((m) => m[0]))];
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "DELETE") {
        calls.delete += 1;
        ids.forEach((id) => store.delete(id));
        res.end(JSON.stringify({ success: true, data: { success: true, results: ids.map((id) => ({ id, deleted: true })) }, meta: {} }));
        return;
      }
      calls.ingest += 1;
      ids.forEach((id) => store.add(id));
      res.end(JSON.stringify({ success: true, data: { success: true, results: ids.map((id) => ({ id, status: "queued" })) }, meta: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { store, calls, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("an edit-hook sync deletes the chunks a shrunk file no longer has; unchanged and grown files delete nothing", async () => {
  const api = await storingServer();
  const dataDir = tempDir("shrink-edit-data");
  const workspace = tempDir("shrink-edit-ws");
  const file = path.join(workspace, "notes.md");
  const env = {
    HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, CLAUDE_PLUGIN_DATA: dataDir,
    HYDRADB_MAX_MEMORY_CHARS_PER_CHUNK: "600", HYDRADB_MAX_MEMORY_CHUNKS_PER_FILE: "5"
  };
  // Each 500-character block is one chunk under a 600-character limit.
  const edit = async (blocks) => {
    fs.writeFileSync(file, Array.from({ length: blocks }, (_, n) => `block ${n + 1} ${"x".repeat(490)}`).join("\n\n"));
    const hook = await runHook("post-tool-use", { env, cwd: workspace, stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: file } }) });
    assert.equal(hook.code, 0, hook.stderr);
  };
  const chunkNumbers = () => [...api.store].map((id) => Number(id.split(":chunk:")[1])).sort();
  try {
    await edit(3);
    assert.deepEqual(chunkNumbers(), [1, 2, 3]);

    await edit(2);
    assert.deepEqual(chunkNumbers(), [1, 2], "the third chunk is no longer searchable");
    assert.equal(api.calls.delete, 1);
    assert.deepEqual(readState(dataDir).pendingDeletes, { memory: [], knowledge: [] }, "nothing is left queued");

    const before = { ...api.calls };
    const hook = await runHook("post-tool-use", { env, cwd: workspace, stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: file } }) });
    assert.equal(hook.code, 0);
    assert.deepEqual(api.calls, before, "an unchanged file sends nothing");

    await edit(4);
    assert.deepEqual(chunkNumbers(), [1, 2, 3, 4]);
    assert.equal(api.calls.delete, 1, "a file that grew deletes nothing");
  } finally {
    api.close();
  }
});

test("every request names the plugin and its version in X-HydraDB-Client", async () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const clients = [];
  const api = await billingServer((route, ids, req) => {
    clients.push(req.headers["x-hydradb-client"]);
    return route === "query" ? OK_QUERY : okIngest(ids);
  });
  const dataDir = tempDir("client-header-data");
  const workspace = tempDir("client-header-ws");
  const env = { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db", HYDRADB_BASE_URL: api.url, HYDRADB_CAPTURE_MODE: "turn", CLAUDE_PLUGIN_DATA: dataDir };
  try {
    await runHook("user-prompt-submit", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", prompt: "which queue does the orders service read from?" }) });
    await runHook("stop", { env, cwd: workspace, stdin: JSON.stringify({ session_id: "s", last_assistant_message: "The orders service reads from the orders queue." }) });
    assert.ok(api.calls.query > 0 && api.calls.ingest > 0, JSON.stringify(api.calls));
    assert.deepEqual(clients, Array(clients.length).fill(`hydradb-claude-code/${version}`));
  } finally {
    api.close();
  }
});
