// A local stand-in for the HydraDB API. It records every request the plugin sends and answers
// from fixtures/api-responses.json, which e2e/record.mjs captured from the real API.
//
// Statuses the recorder cannot provoke on demand (403, 429, 500, 503) reuse the recorded error
// envelope of the same route family with the status, code and message the API server sends for
// them (application/internal/apierr and api/middleware in hydradb-application).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "api-responses.json"), "utf8")
);

/** Route families the plugin calls, and whether a repeat of the request changes state. */
export const FAMILIES = {
  ingest: { method: "POST", path: "/context/ingest", write: true },
  query: { method: "POST", path: "/query", write: false },
  delete: { method: "DELETE", path: "/context", write: true }
};

/** Simulated results. `ambiguous` ones leave a client unable to know whether a write landed. */
export const RESULTS = {
  "400": { status: 400, recorded: true },
  "401": { status: 401, recorded: true },
  "403": { status: 403, code: "FORBIDDEN", message: "insufficient role for this action" },
  "404": { status: 404, recorded: true },
  "429": { status: 429, code: "RATE_LIMITED", message: "rate limit exceeded", headers: { "retry-after": "1" } },
  "500": { status: 500, code: "INTERNAL_ERROR", message: "internal server error", ambiguous: true },
  "503": {
    status: 503,
    code: "TENANT_INFRA_NOT_READY",
    message:
      "This workspace is moving to its dedicated infrastructure after its upgrade. Writes resume when the move completes, usually within a few minutes. Retry after the Retry-After interval.",
    headers: { "retry-after": "60" }
  },
  reset: { ambiguous: true },
  timeout: { ambiguous: true },
  non_json: { status: 200 },
  empty_object: { status: 200 },
  empty_list: { status: 200 }
};

const clone = (value) => JSON.parse(JSON.stringify(value));

function familyOf(method, pathname) {
  return Object.entries(FAMILIES).find(([, family]) => family.method === method && family.path === pathname)?.[0];
}

function derivedError(family, result) {
  const template = clone(FIXTURES.families[family]["401"]);
  template.status = result.status;
  template.headers = { "content-type": template.headers["content-type"], ...(result.headers || {}) };
  template.body.error = { code: result.code, message: result.message };
  template.body.detail = { error_code: result.code, message: result.message, success: false };
  return template;
}

function okResponse(family, request, overrides) {
  if (family === "query") {
    const kind = request.json?.type === "knowledge" ? "knowledge" : "memory";
    const response = clone(FIXTURES.families.query[`ok_${kind}`]);
    if (overrides.queryResponses?.[kind]) return { ...response, ...clone(overrides.queryResponses[kind]) };
    if (overrides.queryChunks?.[kind]) {
      const { chunks, llmPrompt } = overrides.queryChunks[kind];
      response.body.data.chunks = chunks;
      response.body.data.sources = [];
      response.body.data.llm_prompt = llmPrompt;
    }
    return response;
  }
  if (family === "ingest") {
    const kind = request.form?.type === "knowledge" ? "knowledge" : "memory";
    const response = clone(FIXTURES.families.ingest[`ok_${kind}`]);
    const items = JSON.parse((kind === "knowledge" ? request.form?.app_knowledge : request.form?.memories) || "[]");
    const template = response.body.data.results[0];
    response.body.data.results = items.map((item) => ({ ...template, id: item.id ?? item.source_id, title: item.title ?? template.title }));
    response.body.data.success_count = items.length;
    return response;
  }
  const response = clone(FIXTURES.families.delete.ok);
  const ids = request.json?.ids || [];
  response.body.data.results = ids.map((id) => ({ id, deleted: true }));
  response.body.data.deleted_count = ids.length;
  response.body.data.user_memory_deleted = ids.length;
  response.body.data.message = `Successfully deleted ${ids.length} ${request.json?.type || "memory"} source(s)`;
  return response;
}

function emptyListResponse(family, request) {
  const response = okResponse(family, request, {});
  const data = response.body.data;
  if (family === "query") {
    data.chunks = [];
    data.sources = [];
    data.graph_context = null;
    data.llm_prompt = "# Instructions\n\nThis is the response markdown for the query: deploy window\n\nNo results found for this query.\n";
  } else {
    data.results = [];
    data.success_count = 0;
    data.deleted_count = 0;
    data.user_memory_deleted = 0;
  }
  return response;
}

async function readRequest(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const url = new URL(req.url, "http://127.0.0.1");
  const record = {
    method: req.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()),
    headers: { ...req.headers },
    raw: raw.toString("utf8"),
    json: undefined,
    form: undefined
  };
  const contentType = req.headers["content-type"] || "";
  if (contentType.includes("multipart/form-data")) {
    const form = await new Response(raw, { headers: { "content-type": contentType } }).formData();
    record.form = {};
    for (const [key, value] of form.entries()) {
      record.form[key] = typeof value === "string" ? value : `[file ${value.name}]`;
    }
  } else if (raw.length) {
    try {
      record.json = JSON.parse(record.raw);
    } catch {
      record.json = undefined;
    }
  }
  return record;
}

/**
 * Start the simulator on 127.0.0.1 with an ephemeral port.
 * @param {{slowMs?: number}} options - how long a `timeout` result stalls before answering
 */
export async function startSimulator({ slowMs = 3500 } = {}) {
  const requests = [];
  const plan = {};
  const overrides = {};
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const request = await readRequest(req);
    const family = familyOf(request.method, request.path);
    request.family = family;
    requests.push(request);

    const resultName = family ? plan[family] : undefined;
    const send = ({ status, headers, body }) => {
      if (res.destroyed) {
        return;
      }
      const text = typeof body === "string" ? body : JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
      res.end(text);
    };

    if (!family) {
      send({ status: 404, headers: {}, body: { success: false, data: null, error: { code: "NOT_FOUND", message: `simulator has no route ${request.method} ${request.path}` } } });
      return;
    }
    if (!resultName) {
      send(okResponse(family, request, overrides));
      return;
    }

    const result = RESULTS[resultName];
    switch (resultName) {
      case "reset":
        req.socket.destroy();
        return;
      case "timeout":
        setTimeout(() => send(okResponse(family, request, overrides)), slowMs);
        return;
      case "non_json":
        send({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<html><body>upstream gateway page</body></html>" });
        return;
      case "empty_object":
        send({ status: 200, headers: {}, body: {} });
        return;
      case "empty_list":
        send(emptyListResponse(family, request));
        return;
      default:
        send(result.recorded ? clone(FIXTURES.families[family][resultName]) : derivedError(family, result));
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** Answer `family` with the named result from RESULTS, or the recorded good answer when null. */
    setResult(family, resultName) {
      if (resultName == null) {
        delete plan[family];
      } else {
        plan[family] = resultName;
      }
    },
    /**
     * Serve these chunks for good queries of one kind ("memory" or "knowledge"), with this
     * llm_prompt. Without one the response has none, as from a server that does not send it.
     */
    setQueryChunks(kind, chunks, llmPrompt) {
      overrides.queryChunks = { ...(overrides.queryChunks || {}), [kind]: { chunks, llmPrompt } };
    },
    setQueryResponse(kind, body, status = 200) {
      overrides.queryResponses = { ...(overrides.queryResponses || {}), [kind]: { body, status } };
    },
    clear() {
      requests.length = 0;
      for (const key of Object.keys(plan)) delete plan[key];
      for (const key of Object.keys(overrides)) delete overrides[key];
    },
    count(family) {
      return requests.filter((request) => request.family === family).length;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

export { FIXTURES };
