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
