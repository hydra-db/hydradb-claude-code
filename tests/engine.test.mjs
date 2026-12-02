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

const tempDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `hydradb-engine-${label}-`));

/** A localhost port with nothing listening on it. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Run the engine as a host hook does; resolve with its output and how long the process lived. */
function runHook(subcommand, { env, cwd, stdin = "{}" }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [PLUGIN, subcommand], { cwd, env: { ...CLEAN_ENV, ...env } });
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
      'echo "start $1 $input" >> "$FAKE_LOG"',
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
