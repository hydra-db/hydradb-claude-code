import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHydraContextBlock } from "../scripts/lib/context-format.mjs";
import { createHydraWrapper } from "../scripts/lib/hydra/index.mjs";
import { HydraClient, normalizeRetrievalResponse } from "../scripts/lib/hydra-client.mjs";

test("released SDK keeps split knowledge and memory multipart payloads", async () => {
  const items = [{ id: "workspace-id", title: "README.md", content: { text: "Workspace evidence" } }];
  const memories = [{ source_id: "memory-id", text: "Conversation evidence", infer: true }];
  const calls = [];
  const client = new HydraClient({ apiKey: "synthetic-ingest-key", tenantId: "database", subTenantId: "collection",
    fetch: async (url, init) => {
      const form = init.body;
      const kind = form.get("type");
      calls.push(kind);
      assert.ok(String(url).endsWith("/context/ingest"));
      assert.equal(form.get("database"), "database");
      assert.equal(form.get("tenant_id"), "database");
      assert.equal(form.get("collection"), "collection");
      assert.equal(new Headers(init.headers).get("API-Version"), "2");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-ingest-key");
      assert.ok(init.signal);
      assert.deepEqual(JSON.parse(form.get(kind === "knowledge" ? "app_knowledge" : "memories")), kind === "knowledge" ? items : memories);
      return Response.json({ success: true, data: { results: [{ id: kind === "knowledge" ? "workspace-id" : "memory-id", status: "queued" }] } });
    }
  });
  const knowledge = await client.uploadKnowledge(items);
  const memory = await client.addMemories(memories);
  assert.deepEqual(knowledge.acceptedIds, ["workspace-id"]);
  assert.deepEqual(knowledge.failedIds, []);
  assert.deepEqual(memory.acceptedIds, ["memory-id"]);
  assert.deepEqual(memory.failedIds, []);
  assert.deepEqual(calls, ["knowledge", "memory"]);
});

test("database deletion accepts the production 202 cleanup envelope", async () => {
  const wrapper = createHydraWrapper({ apiKey: "synthetic-delete-key", fetch: async (url, init) => {
    const parsed = new URL(url);
    assert.ok(parsed.pathname.endsWith("/databases"));
    assert.equal(parsed.searchParams.get("database"), "database");
    assert.equal(init.method, "DELETE");
    assert.equal(new Headers(init.headers).get("API-Version"), "2");
    return Response.json({ success: true, data: { database: "database", deleted: true, cleanup_pending: true } }, { status: 202 });
  } });
  const result = await wrapper.databases.delete({ database: "database" });
  assert.equal(result.database, "database");
  assert.equal(result.cleanup_pending, true);
  const conflict = createHydraWrapper({ apiKey: "synthetic-delete-key", fetch: async () =>
    Response.json({ success: false, data: null, error: { code: "DELETE_IN_PROGRESS", message: "Cleanup already running" } }, { status: 409 })
  });
  await assert.rejects(conflict.databases.delete({ database: "database" }), error => {
    assert.match(error.message, /409/);
    assert.match(error.message, /DELETE_IN_PROGRESS/);
    assert.match(error.message, /Cleanup already running/);
    return true;
  });
});

test("inspect and ingestion status preserve production structured errors and source failures", async () => {
  for (const operation of ["inspect", "ingestionStatus"]) {
    for (const status of [401, 402, 404, 422, 500]) {
      let calls = 0;
      const wrapper = createHydraWrapper({ apiKey: "synthetic-status-key", tenantId: "database", subTenantId: "collection",
        fetch: async (url, init) => {
          calls++;
          const parsed = new URL(url);
          assert.equal(parsed.searchParams.get("database"), "database");
          assert.equal(parsed.searchParams.get("collection"), "collection");
          assert.equal(init.method, "GET");
          if (operation === "inspect") assert.equal(parsed.searchParams.get("mode"), "both");
          return Response.json({ success: false, data: null,
            error: { code: "SUBSCRIPTION_REQUIRED", message: "Upgrade required", param: "database", details: { plan: "ship" } },
            detail: { error: "Upgrade required", upgrade_url: "https://example.invalid/upgrade" }
          }, { status });
        }
      });
      await assert.rejects(wrapper.context[operation]({ id: "source-id", ids: ["source-id"], mode: "both" }), error => {
        assert.match(error.message, new RegExp(String(status)));
        assert.match(error.message, /SUBSCRIPTION_REQUIRED/);
        assert.match(error.message, /Upgrade required/);
        assert.match(error.message, /https:\/\/example\.invalid\/upgrade/);
        assert.match(error.message, /ship/);
        return true;
      });
      assert.equal(calls, 1);
    }
  }
  const wrapper = createHydraWrapper({ apiKey: "synthetic-status-key", tenantId: "database", fetch: async () =>
    Response.json({ success: true, data: { results: [{ id: "unknown-source", status: "errored", error: { code: "FILE_NOT_FOUND", message: "Source not found" } }] } })
  });
  const result = await wrapper.context.ingestionStatus({ ids: ["unknown-source"] });
  assert.equal(result.results[0].status, "errored");
  assert.equal(result.results[0].error.code, "FILE_NOT_FOUND");
});


test("real SDK split recall retains graph and declared relation provenance with redacted opaque metadata", async () => {
  const credential = "production-retention-test-credential";
  const graph = { paths: [{ chunk_ids: ["chunk-1"], combined_context: `Graph evidence ${credential}`,
    relevancy_score: 0.9, triplets: [{ source: { entity_id: "entity-1", name: "Ada" },
      relation: { canonical_predicate: "works_at", context: "password=graph-password-value" },
      target: { entity_id: "entity-2", name: "Acme" } }] }] };
  const forcefulRelations = { declared: [{ via: { from: "source-1", to: "source-2" }, chunk: {
    id: "source-2", chunk_uuid: "linked-chunk", chunk_content: `Linked evidence ${credential}`,
    metadata: { customerID: "upper", customer_id: "lower", nestedMap: { keyID: "visible", access_token: "hidden-token" } },
    additional_metadata: { referenceID: "ref", reference_id: "other", note: "password=metadata-password-value" }
  } }], inferred: [] };
  const legacy = { chunks: [{ id: "source-1", chunk_uuid: "chunk-1", chunk_content: "Existing chunk" }],
    graph_context: { query_paths: [{ triplets: [{ source: { name: "Ada" }, relation: { canonical_predicate: "uses" }, target: { name: "HydraDB" } }] }],
      chunk_relations: [], chunk_id_to_group_ids: {} },
    additional_context: { linked: { source_title: "Existing source", chunk_content: "Existing linked context" } },
    llm_prompt: "Existing split prompt" };
  let calls = 0;
  const client = new HydraClient({ apiKey: credential, tenantId: "database", subTenantId: "collection", fetch: async (url, init) => {
    calls++;
    assert.ok(String(url).endsWith("/query"));
    const body = JSON.parse(init.body);
    assert.equal(body.type, "knowledge");
    assert.equal(body.database, "database");
    assert.equal(body.collection, "collection");
    assert.equal(new Headers(init.headers).get("API-Version"), "2");
    return Response.json({ success: true, data: { ...legacy, graph, forceful_relations: forcefulRelations } });
  } });
  const result = await client.recallKnowledge("query");
  assert.equal(calls, 1);
  assert.deepEqual(result.graph.paths[0].chunk_ids, ["chunk-1"]);
  assert.equal(result.graph.paths[0].relevancy_score, 0.9);
  assert.equal(result.graph.paths[0].triplets[0].source.entity_id, "entity-1");
  assert.deepEqual(result.forcefulRelations.declared[0].via, { from: "source-1", to: "source-2" });
  assert.deepEqual(result.forcefulRelations.inferred, []);
  const chunk = result.forcefulRelations.declared[0].chunk;
  assert.equal(chunk.id, "source-2");
  assert.equal(chunk.chunk_uuid, "linked-chunk");
  assert.deepEqual(chunk.metadata, { customerID: "upper", customer_id: "lower", nestedMap: { keyID: "visible", access_token: "[REDACTED]" } });
  assert.equal(chunk.additional_metadata.referenceID, "ref");
  assert.equal(chunk.additional_metadata.reference_id, "other");
  for (const secret of [credential, "graph-password-value", "hidden-token", "metadata-password-value"]) assert.ok(!JSON.stringify(result).includes(secret));
  const { graph: retainedGraph, forcefulRelations: retainedRelations, ...legacyResult } = result;
  const baseline = normalizeRetrievalResponse(legacy);
  assert.deepEqual(legacyResult, baseline);
  assert.equal(Object.hasOwn(baseline, "graph"), false);
  assert.equal(Object.hasOwn(baseline, "forcefulRelations"), false);
  assert.equal(buildHydraContextBlock({ query: "query", knowledge: result, maxContextChars: 7000 }),
    buildHydraContextBlock({ query: "query", knowledge: baseline, maxContextChars: 7000 }));
});

test("real SDK relations preserves nested opaque properties without case collisions", async () => {
  const properties = { customerID: 1, customer_id: 2, nestedMap: { externalID: "upper", external_id: "lower" },
    list: [{ accountID: 3, account_id: 4 }], token_count: 120 };
  const wrapper = createHydraWrapper({ apiKey: "properties-test-credential", tenantId: "database", fetch: async (url, init) => {
    assert.ok(String(url).includes("/context/relations"));
    assert.equal(init.method, "GET");
    return Response.json({ success: true, data: { relations: [{ properties }] } });
  } });
  const result = await wrapper.context.relations({ id: "source-1" });
  assert.deepEqual(result.relations[0].properties, properties);
});

test("query forwards additive options and preserves envelope warnings", async () => {
  let request;
  const wrapper = createHydraWrapper({ sdkClient: { query: async (args) => {
    request = args;
    return { success: true, data: { chunks: [] }, meta: { warnings: [{ code: "partial", collections: ["c"] }] } };
  } } });
  const result = await wrapper.context.query({ query: "q", include_table_sql: false, table_limit: 0 });
  assert.equal(request.includeTableSql, false);
  assert.equal(request.tableLimit, 0);
  assert.deepEqual(result.warnings, [{ code: "partial", collections: ["c"] }]);
});

test("retrieval exposes additive structured fields", () => {
  const result = normalizeRetrievalResponse({
    chunks: [{ text: "x", chunk_metadata: { page: 2 } }],
    tabular_data: [{ rows: [[1]] }], temporal_facts: [{ observed_at: "2025-01-01" }],
    graph_context: { query_paths: [{ triplets: [{ source: { name: "a", database: "db", collection: "c", source_id: "s", read_status: "ready" }, relation: { canonical_predicate: "is" }, target: { name: "b" } }] }] },
    warnings: [{ code: "partial", collections: ["c"] }]
  });
  assert.deepEqual(result.chunks[0].chunkMetadata, { page: 2 });
  assert.deepEqual(result.tabularData, [{ rows: [[1]] }]);
  assert.equal(result.temporalFacts[0].observed_at, "2025-01-01");
  assert.deepEqual(result.warnings[0].collections, ["c"]);
  assert.equal(result.graphContext.queryPathsDetailed[0].triplets[0].source.database, "db");
});

test("retrieval preserves and safely renders server prompts", () => {
  const snakeCase = normalizeRetrievalResponse({
    chunks: [],
    llm_prompt: "Use this summary with password=verylongpassword"
  });
  assert.match(snakeCase.llmPrompt, /Use this summary/);
  assert.match(snakeCase.llmPrompt, /REDACTED/);
  assert.ok(!snakeCase.llmPrompt.includes("verylongpassword"));

  const camelCase = normalizeRetrievalResponse({ chunks: [], llmPrompt: "camel prompt" });
  assert.equal(camelCase.llmPrompt, "camel prompt");
  assert.equal(normalizeRetrievalResponse({ chunks: [] }).llmPrompt, "");
  assert.equal(normalizeRetrievalResponse({ chunks: [], llm_prompt: "" }).llmPrompt, "");

  const context = buildHydraContextBlock({
    query: "q",
    knowledge: camelCase,
    maxContextChars: 3000
  });
  assert.match(context, /Reference only/);
  assert.match(context, /=== KNOWLEDGE ===/);
  assert.match(context, /camel prompt/);
});

test("chunk rendering retains owner text and cut markers alongside a server prompt", () => {
  const stored = "Owner chunk evidence ".repeat(55);
  const result = normalizeRetrievalResponse({
    chunks: [{ id: "source-id", chunk_content: stored }],
    llm_prompt: "Stale server summary"
  });
  assert.equal(result.llmPrompt, "Stale server summary");
  const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  assert.match(context, /Owner chunk evidence/);
  assert.match(context, /\[truncated: \d+ more characters; source source-id\]/);
  assert.ok(!context.includes("Stale server summary"));
});

test("recall forwards snake_case options through its wrapper", async () => {
  let request;
  const client = new HydraClient({ sdkClient: { query: async (args) => {
    request = args;
    return { success: true, data: { chunks: [] } };
  } } });
  await client.recallKnowledge("q", { include_table_sql: true, table_limit: 7 });
  assert.equal(request.includeTableSql, true);
  assert.equal(request.tableLimit, 7);
});

test("HydraClient preserves metadata keys and redacts sensitive properties", async () => {
  const metadata = {
    customerID: "first", customer_id: "second", nestedMap: {
      customerID: 1, customer_id: 2, token_count: 120, tokenizer: "cl100k_base", password: "short", token: 123,
      secret: { nested: "hidden" }, api_key: "abc", "API key": "def",
      authorization: "bearer", cookie: ["session"], private_key: "key",
      safeText: "password=verylongpassword"
    }, list: [{ accessToken: "secret value", validKey: "visible" }]
  };
  for (const field of ["chunkMetadata", "chunk_metadata"]) {
    const client = new HydraClient({ sdkClient: { query: async () => ({
      success: true, data: { chunks: [{ chunkContent: "hello", [field]: metadata }] }
    }) } });
    const result = await client.recallKnowledge("q");
    const actual = result.chunks[0].chunkMetadata;
    assert.equal(actual.customerID, "first");
    assert.equal(actual.customer_id, "second");
    assert.equal(actual.nestedMap.customerID, 1);
    assert.equal(actual.nestedMap.customer_id, 2);
    assert.equal(actual.nestedMap.token_count, 120);
    assert.equal(actual.nestedMap.tokenizer, "cl100k_base");
    for (const key of ["password", "token", "secret", "api_key", "API key", "authorization", "cookie", "private_key"]) {
      assert.equal(actual.nestedMap[key], "[REDACTED]");
    }
    assert.equal(actual.nestedMap.safeText, "[REDACTED:generic-secret]");
    assert.deepEqual(actual.list, [{ accessToken: "[REDACTED]", validKey: "visible" }]);
  }
});

test("vendored SDK recall retains and redacts wire metadata", async () => {
  const client = new HydraClient({ apiKey: "test-key", tenantId: "test-db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [{
      chunk_content: "hello", chunk_metadata: { customerID: "one", customer_id: "two", password: "short" }
    }] } }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  assert.deepEqual(result.chunks[0].chunkMetadata, {
    customerID: "one", customer_id: "two", password: "[REDACTED]"
  });
});

test("real SDK serializes per-request table options and preserves record keys", async () => {
  const sent = [];
  const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async (url, init) => {
    sent.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ success: true, data: { chunks: [],
      tabular_data: { records: [{ customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } }] }
    } }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const [a, b] = await Promise.all([
    client.recallKnowledge("a", { include_table_sql: false, table_limit: 0 }),
    client.recallKnowledge("b", { include_table_sql: true, table_limit: 9 })
  ]);
  assert.deepEqual(a.tabularData.records[0], { customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } });
  assert.deepEqual(b.tabularData, a.tabularData);
  assert.deepEqual(sent.map(x => [x.body.query, x.body.include_table_sql, x.body.table_limit]).sort(), [["a", false, 0], ["b", true, 9]]);
  assert.ok(sent.every(x => x.init.signal && x.init.method === "POST"));
  assert.ok(sent.every(x => new Headers(x.init.headers).get("authorization")));
});

test("agent context includes bounded table and warnings from real recall", async () => {
  async function recall(data, warnings) {
    const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
      new Response(JSON.stringify({ success: true, data, meta: { warnings } }), { status: 200, headers: { "content-type": "application/json" } }) });
    return client.recallKnowledge("q");
  }
  const table = { records: [{ customerID: "A", customer_id: "B" }] };
  for (const data of [{ chunks: [], tabular_data: table }, { chunks: [{ chunk_content: "prose" }], tabular_data: table, llm_prompt: "server prompt" }]) {
    const result = await recall(data, [{ code: "PARTIAL", message: "incomplete", collections: ["db"] }]);
    const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
    assert.match(context, /customerID/); assert.match(context, /customer_id/);
    assert.match(context, /PARTIAL/); assert.match(context, /incomplete/);
    if (data.chunks.length) assert.match(context, /prose|server prompt/);
  }
  const warningOnly = await recall({ chunks: [] }, [{ code: "PARTIAL", message: "incomplete" }]);
  assert.match(buildHydraContextBlock({ query: "q", knowledge: warningOnly, maxContextChars: 3000 }), /PARTIAL/);
  const huge = await recall({ chunks: [], tabular_data: { records: Array.from({length: 100}, (_, i) => ({ value: "x".repeat(300), i })) } }, []);
  const context = buildHydraContextBlock({ query: "q", knowledge: huge, maxContextChars: 1200 });
  assert.ok(context.length <= 1200); assert.match(context, /omitted/i);
});

test("table bridge preserves SDK error handling and timeout cancellation", async () => {
  let calls = 0;
  const failing = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: "denied" }), { status: 403, headers: { "content-type": "application/json" } });
  } });
  await assert.rejects(failing.recallKnowledge("q", { include_table_sql: true }), /403/);
  assert.equal(calls, 1);
  let aborted = false;
  const slow = new HydraClient({ apiKey: "test", tenantId: "db", requestTimeoutMs: 5, fetch: async (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
      aborted = true; reject(new DOMException("aborted", "AbortError"));
    }, { once: true }))
  });
  await assert.rejects(slow.recallKnowledge("q", { table_limit: 2 }), /timed out|aborted|timeout/i);
  assert.equal(aborted, true);
});

test("table records and agent context redact segmented credentials without erasing metadata", async () => {
  const record = {
    admin_password: "p@ss", signing_secret: "signing", aws_secret_access_key: "aws-key",
    secret_key: "secret-key-value", webhook_secret: "webhook-value",
    "x-api-key": "header-api-value", personal_access_token: "personal-token-value",
    dbPrivateKey: { value: "private-value" }, authorization_header: "auth-value", session_cookie: "cookie-value",
    token_count: 120, tokenizer: "cl100k_base", cookie_policy_enabled: true
  };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } })
  });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["admin_password", "signing_secret", "aws_secret_access_key", "secret_key", "webhook_secret", "x-api-key", "personal_access_token", "dbPrivateKey", "authorization_header", "session_cookie"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.cookie_policy_enabled, true);
  const text = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const secret of ["p@ss", "signing\"", "aws-key", "secret-key-value", "webhook-value", "header-api-value", "personal-token-value", "private-value", "auth-value", "cookie-value"]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /"token_count":120/);
  assert.match(text, /"tokenizer":"cl100k_base"/);
  assert.match(text, /"cookie_policy_enabled":true/);
});

test("compact legacy credential names are redacted in records and agent context", async () => {
  const record = { accesstoken: "compact-token-value", clientsecret: "compact-secret-value",
    dbpassword: "compact-db-value", AUTHPASSWORD: "compact-auth-value", DBPASSWORD: "compact-upper-db-value",
    token_count: 120, tokenizer: "cl100k_base", tokencount: 121, cookie_policy_enabled: true };
  const client = new HydraClient({ apiKey: "test", tenantId: "db", fetch: async () =>
    new Response(JSON.stringify({ success: true, data: { chunks: [], tabular_data: { records: [record] } } }),
      { status: 200, headers: { "content-type": "application/json" } }) });
  const result = await client.recallKnowledge("q");
  const actual = result.tabularData.records[0];
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.equal(actual[key], "[REDACTED]", key);
  }
  assert.equal(actual.token_count, 120);
  assert.equal(actual.tokenizer, "cl100k_base");
  assert.equal(actual.tokencount, 121);
  assert.equal(actual.cookie_policy_enabled, true);
  const context = buildHydraContextBlock({ query: "q", knowledge: result, maxContextChars: 3000 });
  for (const key of ["accesstoken", "clientsecret", "dbpassword", "AUTHPASSWORD", "DBPASSWORD"]) {
    assert.ok(!context.includes(record[key]), key);
    assert.ok(context.includes(`"${key}":"[REDACTED]"`), key);
  }
  assert.match(context, /"token_count":120/);
  assert.match(context, /"tokenizer":"cl100k_base"/);
  assert.match(context, /"tokencount":121/);
  assert.match(context, /"cookie_policy_enabled":true/);
});
