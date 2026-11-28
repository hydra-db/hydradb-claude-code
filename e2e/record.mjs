#!/usr/bin/env node
// Records the real API's answers for every route family the plugin calls (ingest, query,
// delete) into e2e/fixtures/api-responses.json, which the simulator serves. Per family it
// records one good call, an invalid body (400), a bad key (401) and a missing database (404).
//
//   HYDRADB_E2E_BASE_URL=https://... HYDRADB_E2E_API_KEY=... npm run e2e:record
//
// It creates and deletes its own throwaway database. Keys and presigned URLs are redacted.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApi, throwawayDatabaseName } from "./lib/api.mjs";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "api-responses.json");
const KEPT_HEADERS = ["content-type", "retry-after", "www-authenticate"];

const baseUrl = process.env.HYDRADB_E2E_BASE_URL;
const apiKey = process.env.HYDRADB_E2E_API_KEY;
for (const [name, value] of [["HYDRADB_E2E_BASE_URL", baseUrl], ["HYDRADB_E2E_API_KEY", apiKey]]) {
  if (!value) {
    process.stderr.write(`${name} is required to record fixtures\n`);
    process.exit(2);
  }
}

const api = createApi({ baseUrl, apiKey });
const badKey = createApi({ baseUrl, apiKey: "not-a-real-key" });
const database = throwawayDatabaseName("plugin");
const missing = `${database}-missing`;

function redact(value) {
  const text = JSON.stringify(value)
    .split(apiKey)
    .join("[REDACTED:key]")
    .replace(/https:\/\/[^"]*X-Amz-[^"]*/g, "[REDACTED:presigned-url]");
  return JSON.parse(text);
}

function keep(response) {
  return redact({
    status: response.status,
    headers: Object.fromEntries(KEPT_HEADERS.filter((name) => response.headers[name]).map((name) => [name, response.headers[name]])),
    body: response.body
  });
}

const memoryForm = (db) => ({
  database: db,
  tenant_id: db,
  type: "memory",
  upsert: "true",
  memories: JSON.stringify([
    { text: "Recorded fixture memory: the deploy window is Tuesday.", infer: false, is_markdown: false, title: "Claude Code manual memory", source_id: "manual-memory:fixture" }
  ])
});
const knowledgeForm = (db) => ({
  database: db,
  tenant_id: db,
  type: "knowledge",
  app_knowledge: JSON.stringify([
    {
      id: "claude-file:fixture",
      tenant_id: db,
      sub_tenant_id: "",
      title: "docs/fixture.md",
      source: "claude-code-plugin",
      description: "Workspace context synced from fixture",
      url: "hydradb://workspace/fixture/docs/fixture.md",
      timestamp: "2026-11-28T00:00:00.000Z",
      content: { text: "# Fixture\nThe release train leaves on Thursdays." },
      metadata: { workspace: "fixture", relative_path: "docs/fixture.md", extension: ".md" },
      additional_metadata: { size_bytes: 47, plugin: "hydradb" }
    }
  ])
});
const query = (db, type, extra = {}) => ({ database: db, query: "deploy window release train", type, mode: "fast", max_results: 6, alpha: 0.8, recency_bias: 0, graph_context: true, ...extra });

const fixtures = { recorded_at: new Date().toISOString(), base_url: "[REDACTED:base-url]", families: {} };

async function pollCompleted(ids) {
  const deadline = Date.now() + 600000;
  for (;;) {
    const statuses = await api.sourceStatuses(database, ids);
    if (ids.every((id) => ["completed", "errored", "failed"].includes(statuses[id]?.indexing_status))) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`fixtures never indexed: ${JSON.stringify(statuses)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

try {
  await api.createDatabase(database);
  await api.waitDatabaseReady(database);

  fixtures.families.ingest = {
    ok_memory: keep(await api.request("POST", "/context/ingest", { form: memoryForm(database) })),
    ok_knowledge: keep(await api.request("POST", "/context/ingest", { form: knowledgeForm(database) })),
    "400": keep(await api.request("POST", "/context/ingest", { form: { ...memoryForm(database), memories: "not json" } })),
    "401": keep(await badKey.request("POST", "/context/ingest", { form: memoryForm(database) })),
    "404": keep(await api.request("POST", "/context/ingest", { form: memoryForm(missing) }))
  };

  await pollCompleted(["manual-memory:fixture", "claude-file:fixture"]);

  fixtures.families.query = {
    ok_memory: keep(await api.request("POST", "/query", { json: query(database, "memory") })),
    ok_knowledge: keep(await api.request("POST", "/query", { json: query(database, "knowledge") })),
    "400": keep(await api.request("POST", "/query", { json: query(database, "memory", { mode: "bogus" }) })),
    "401": keep(await badKey.request("POST", "/query", { json: query(database, "memory") })),
    "404": keep(await api.request("POST", "/query", { json: query(missing, "memory") }))
  };

  fixtures.families.delete = {
    ok: keep(await api.request("DELETE", "/context", { json: { database, ids: ["manual-memory:fixture", "manual-memory:absent"], type: "memory" } })),
    "400": keep(await api.request("DELETE", "/context", { json: { database, type: "memory" } })),
    "401": keep(await badKey.request("DELETE", "/context", { json: { database, ids: ["claude-file:fixture"], type: "knowledge" } })),
    "404": keep(await api.request("DELETE", "/context", { json: { database: missing, ids: ["claude-file:fixture"], type: "knowledge" } }))
  };

  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(fixtures, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${path.relative(process.cwd(), OUT)}\n`);
} finally {
  await api.deleteDatabase(database).catch((error) => process.stderr.write(`cleanup failed: ${error.message}\n`));
}
