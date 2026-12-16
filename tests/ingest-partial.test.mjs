import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HydraClient } from "../scripts/lib/hydra-client.mjs";
import { classifyIngestion } from "../scripts/lib/hydra/index.mjs";
import { DEFAULTS } from "../scripts/lib/config.mjs";
import { syncWorkspace } from "../scripts/lib/workspace-sync.mjs";

function response(ids, accepted = 1) {
  return {
    success: true,
    data: {
      success: false,
      success_count: accepted,
      failed_count: ids.length - accepted,
      results: ids.map((id, index) => index < accepted
        ? { id, status: "queued", error: null, error_code: null }
        : { id, status: "failed", error: "Refused", error_code: "E1007" })
    }
  };
}

for (const method of ["addMemories", "uploadKnowledge"]) {
  test(`${method} honors an explicit queued row despite deprecated aggregate success false`, async () => {
    let calls = 0;
    const client = new HydraClient({
      apiKey: "partial-ingest-synthetic",
      tenantId: "database",
      subTenantId: "collection",
      fetch: async (url, init) => {
        calls++;
        assert.equal(new URL(url).pathname, "/context/ingest");
        assert.equal(init.method, "POST");
        assert.equal(new Headers(init.headers).get("API-Version"), "2");
        return Response.json(response(["accepted", "refused"]), { status: 202 });
      }
    });
    const payload = ["accepted", "refused"].map((id) => method === "addMemories"
      ? { source_id: id, text: "Evidence" }
      : { id, content: { text: "Evidence" } });
    const result = await client[method](payload);
    assert.deepEqual(result.acceptedIds, ["accepted"]);
    assert.deepEqual(result.failedIds, ["refused"]);
    assert.equal(calls, 1);
  });

  test(`${method} keeps HTTP 400 per-item refusal data on the error path`, async () => {
    let calls = 0;
    const client = new HydraClient({
      apiKey: "partial-ingest-synthetic",
      tenantId: "database",
      subTenantId: "collection",
      fetch: async () => {
        calls++;
        return Response.json({
          ...response(["refused"], 0),
          success: false,
          error: { code: "INVALID_INPUT", message: "Nothing queued" }
        }, { status: 400 });
      }
    });
    const payload = method === "addMemories"
      ? [{ source_id: "refused", text: "Evidence" }]
      : [{ id: "refused", content: { text: "Evidence" } }];
    await assert.rejects(() => client[method](payload), /400/);
    assert.equal(calls, 1);
  });
}

test("aggregate false confirms only explicitly queued rows without failure signals", () => {
  const ids = ["queued", "failed", "bare", "unknown", "errored", "coded", "missing"];
  const result = classifyIngestion(ids, { success: false, results: [
    { id: "queued", status: "queued" },
    { id: "failed", status: "failed" },
    { id: "bare" },
    { id: "unknown", status: "pending" },
    { id: "errored", status: "queued", error: "Refused" },
    { id: "coded", status: "queued", error_code: "E1007" }
  ] });
  assert.deepEqual(result.acceptedIds, ["queued"]);
  assert.deepEqual(result.failedIds, ids.slice(1));
  const unconfirmed = classifyIngestion(["bare"], { success: false });
  assert.deepEqual(unconfirmed.acceptedIds, []);
  assert.deepEqual(unconfirmed.failedIds, ["bare"]);
  const legacy = classifyIngestion(["bare"], { results: [{ id: "bare" }] });
  assert.deepEqual(legacy.acceptedIds, ["bare"]);
  assert.deepEqual(legacy.failedIds, []);
});

for (const accepted of [0, 1]) {
  test(`workspace sync rolls back only the ${accepted} queued chunk of an incomplete file`, async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hydradb-ingest-partial-"));
    try {
      const filePath = path.join(projectRoot, "README.md");
      await fs.writeFile(filePath, "Workspace evidence spans several independently queued memory chunks.");
      const state = { files: {}, pendingDeletes: { memory: [], knowledge: [] } };
      let submitted = [];
      const deleted = [];
      const client = new HydraClient({
        apiKey: "partial-ingest-synthetic",
        tenantId: "database",
        subTenantId: "collection",
        fetch: async (url, init) => {
          if (init.method === "DELETE") {
            assert.equal(new URL(url).pathname, "/context");
            const request = JSON.parse(init.body);
            deleted.push(...request.ids);
            return Response.json({ success: true, data: { results: request.ids.map((id) => ({ id, deleted: true })) } });
          }
          assert.equal(init.method, "POST");
          assert.equal(submitted.length, 0);
          submitted = JSON.parse(init.body.get("memories")).map((item) => item.source_id);
          assert.ok(submitted.length > 1);
          return Response.json(response(submitted, accepted), { status: 202 });
        }
      });
      const summary = await syncWorkspace({
        client,
        config: { ...DEFAULTS, ingestionMode: "memory", maxMemoryCharsPerChunk: 20 },
        projectRoot,
        workspaceName: "fixture",
        state,
        candidatePaths: [filePath]
      });
      assert.equal(summary.synced, 0);
      assert.ok(summary.errors.length > 0);
      assert.deepEqual(Object.keys(state.files), []);
      assert.deepEqual(deleted, submitted.slice(0, accepted));
      assert.deepEqual(state.pendingDeletes, { memory: [], knowledge: [] });
    } finally {
      await fs.rm(projectRoot, { recursive: true, force: true });
    }
  });
}
