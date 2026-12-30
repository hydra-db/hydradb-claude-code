import { createHydraWrapper, classifyIngestion, HydraBillingError } from "./hydra/index.mjs";
import { splitServerPrompt } from "./context-format.mjs";
import { chunkCutMarker, hasCredentialSuffix, normalizeText, redactPartialPrivateKey, redactPrivateKeyBlocks, redactSecrets, truncateMarked, unwrapAppKnowledgeEnvelope } from "./sanitize.mjs";

const DEFAULT_API_BASE = "https://api.hydradb.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_WRITE_TIMEOUT_MS = 15000;

export const DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS =
  "Extract durable user preferences, working style, project decisions, recurring constraints, " +
  "team conventions, and follow-up commitments. Ignore credentials, transient tool noise, " +
  "and low-value chit-chat.";

export const DEFAULT_WORKSPACE_MEMORY_INSTRUCTIONS =
  "Extract durable repository knowledge from documentation, specs, notes, architecture decisions, " +
  "runbooks, and reference content. Prefer stable facts, conventions, requirements, workflows, " +
  "and decisions. Ignore transient chatter, secrets, and code-only implementation details.";

function coerceErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function trimText(value, maxLength = 1200) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function extractChunkText(chunk) {
  if (!chunk || typeof chunk !== "object") {
    return "";
  }

  if (typeof chunk.chunk_content === "string") {
    return unwrapAppKnowledgeEnvelope(chunk.chunk_content);
  }

  if (typeof chunk.text === "string") {
    return chunk.text;
  }

  if (typeof chunk.chunk_text === "string") {
    return chunk.chunk_text;
  }

  if (typeof chunk.content === "string") {
    return chunk.content;
  }

  if (chunk.content && typeof chunk.content.text === "string") {
    return chunk.content.text;
  }

  if (typeof chunk.snippet === "string") {
    return chunk.snippet;
  }

  return "";
}

function extractChunkTitle(chunk) {
  if (!chunk || typeof chunk !== "object") {
    return "";
  }

  return (
    chunk.title ||
    chunk.source_title ||
    chunk.document_title ||
    chunk.source_id ||
    chunk.id ||
    chunk.metadata?.title ||
    ""
  );
}

function extractChunkUuid(chunk) {
  if (!chunk || typeof chunk !== "object") {
    return "";
  }

  return chunk.chunk_uuid || chunk.chunk_id || chunk.id || chunk.source_id || "";
}

function extractExtraContextIds(chunk) {
  if (!chunk || typeof chunk !== "object" || !Array.isArray(chunk.extra_context_ids)) {
    return [];
  }

  return chunk.extra_context_ids.filter((entry) => typeof entry === "string").slice(0, 8);
}

function extractChunkRelations(chunk) {
  if (!chunk || typeof chunk !== "object") {
    return [];
  }

  const relations =
    chunk.graph_context?.chunk_relations ||
    chunk.chunk_relations ||
    chunk.relations ||
    [];

  if (!Array.isArray(relations)) {
    return [];
  }

  return relations
    .map((entry) => {
      if (typeof entry === "string") {
        return entry;
      }
      if (entry && typeof entry === "object") {
        return entry.relation || entry.label || JSON.stringify(entry);
      }
      return "";
    })
    .filter(Boolean)
    .slice(0, 3);
}

const compactCredentialAliases = new Set(
  ["", "access", "refresh", "auth", "authentication", "bearer", "id", "session", "api", "client", "service", "user", "app", "oauth", "db", "database"]
    .flatMap((prefix) => ["authorization", "cookie"]
      .flatMap((suffix) => [prefix + suffix, prefix + suffix + "value", prefix + suffix + "header"]))
);

function isCredentialKey(key) {
  const parts = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.length > 1 && ["value", "header"].includes(parts.at(-1))) parts.pop();
  const tail = parts.slice(-2).join("_");
  return compactCredentialAliases.has(parts.at(-1)) || hasCredentialSuffix(tail) || tail === "secret_key";
}

function redactStructured(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactStructured);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key),
      isCredentialKey(key) ? "[REDACTED]" : redactStructured(entry)
    ])
  );
  return value;
}

function sanitizeNode(node) {
  if (typeof node === "string") {
    return { name: trimText(redactSecrets(node), 120) };
  }

  if (!node || typeof node !== "object") {
    return { name: "" };
  }

  return {
    name: trimText(redactSecrets(node.name || node.label || node.id || ""), 120)
  };
}

function sanitizeRelation(relation) {
  if (typeof relation === "string") {
    return { canonical_predicate: trimText(redactSecrets(relation), 80) };
  }

  if (!relation || typeof relation !== "object") {
    return {};
  }

  return {
    canonical_predicate: trimText(
      redactSecrets(
        relation.canonical_predicate || relation.predicate || relation.label || relation.type || ""
      ),
      80
    ),
    context: trimText(redactSecrets(relation.context || relation.description || ""), 180),
    temporal_details: trimText(
      redactSecrets(relation.temporal_details || relation.time || ""),
      80
    )
  };
}

function sanitizeTriplet(triplet) {
  if (!triplet || typeof triplet !== "object") {
    return null;
  }

  return {
    source: sanitizeNode(triplet.source),
    relation: sanitizeRelation(triplet.relation),
    target: sanitizeNode(triplet.target)
  };
}

function sanitizePath(path) {
  if (typeof path === "string") {
    return trimText(redactSecrets(path), 160);
  }

  if (!path || typeof path !== "object") {
    return null;
  }

  const triplets = Array.isArray(path.triplets)
    ? path.triplets.map((triplet) => sanitizeTriplet(triplet)).filter(Boolean)
    : [];

  if (!triplets.length) {
    const label = trimText(redactSecrets(path.path || path.label || ""), 160);
    return label || null;
  }

  return { triplets };
}

function sanitizeChunkRelation(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const triplets = Array.isArray(entry.triplets)
    ? entry.triplets.map((triplet) => sanitizeTriplet(triplet)).filter(Boolean)
    : [];

  if (!triplets.length) {
    return null;
  }

  return {
    groupId: trimText(redactSecrets(entry.group_id || entry.groupId || ""), 80),
    triplets
  };
}

function sanitizeChunkIdToGroupIds(value) {
  if (!value || typeof value !== "object") {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .map(([chunkId, groupIds]) => [
        trimText(redactSecrets(chunkId), 120),
        Array.isArray(groupIds)
          ? groupIds
              .filter((entry) => typeof entry === "string")
              .map((entry) => trimText(redactSecrets(entry), 80))
              .filter(Boolean)
              .slice(0, 12)
          : []
      ])
      .filter(([chunkId, groupIds]) => chunkId && groupIds.length)
  );
}

function sanitizeAdditionalContextMap(value) {
  if (!value || typeof value !== "object") {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .map(([id, entry]) => {
        if (!entry || typeof entry !== "object") {
          return null;
        }

        const sourceTitle = trimText(
          redactSecrets(entry.source_title || entry.title || entry.document_title || ""),
          120
        );
        const chunkContent = trimText(
          redactSecrets(
            unwrapAppKnowledgeEnvelope(
              entry.chunk_content ||
                entry.chunk_text ||
                entry.text ||
                entry.content?.text ||
                entry.content ||
                ""
            )
          )
        );

        if (!sourceTitle && !chunkContent) {
          return null;
        }

        return [
          trimText(redactSecrets(id), 120),
          {
            source_title: sourceTitle,
            chunk_content: chunkContent
          }
        ];
      })
      .filter(Boolean)
  );
}

function extractQueryPaths(response) {
  const paths =
    response?.graph_context?.query_paths ||
    response?.query_paths ||
    response?.graph_context?.paths ||
    [];

  if (!Array.isArray(paths)) {
    return [];
  }

  return paths
    .map((entry) => {
      if (typeof entry === "string") {
        return trimText(redactSecrets(entry), 160);
      }
      if (entry && typeof entry === "object") {
        return trimText(redactSecrets(entry.path || entry.label || JSON.stringify(entry)), 160);
      }
      return "";
    })
    .filter(Boolean)
    .slice(0, 4);
}

function extractDetailedQueryPaths(response) {
  const paths =
    response?.graph_context?.query_paths ||
    response?.query_paths ||
    response?.graph_context?.paths ||
    [];

  if (!Array.isArray(paths)) {
    return [];
  }

  return paths.map((entry) => sanitizePath(entry)).filter(Boolean).slice(0, 4);
}

// Recall keeps at most CHUNK_TEXT_CHARS of each chunk. A cut chunk says so and how much it left
// out; `textLength` is the stored text's length, so a later, smaller cut can count from it.
const CHUNK_TEXT_CHARS = 1200;

function normalizeChunk(chunk) {
  const stored = redactPartialPrivateKey(redactSecrets(extractChunkText(chunk))).trim();
  const sourceId = redactSecrets(chunk?.source_id || chunk?.id || "");
  return {
    title: trimText(redactSecrets(extractChunkTitle(chunk)), 120),
    sourceTitle: trimText(redactSecrets(extractChunkTitle(chunk)), 120),
    text: truncateMarked(stored, CHUNK_TEXT_CHARS, (_omitted, kept) => chunkCutMarker(stored.length, kept.length, sourceId)),
    textLength: stored.length,
    score:
      typeof chunk?.score === "number"
        ? chunk.score
        : typeof chunk?.relevance_score === "number"
          ? chunk.relevance_score
          : undefined,
    sourceId,
    chunkUuid: trimText(redactSecrets(extractChunkUuid(chunk)), 120),
    extraContextIds: extractExtraContextIds(chunk).map((entry) =>
      trimText(redactSecrets(entry), 120)
    ),
    relations: extractChunkRelations(chunk).map((entry) =>
      trimText(redactSecrets(entry), 120)
    )
  };
}

// The text of a file this plugin synced, from the one-line JSON envelope HydraDB stores it in. Any
// other line comes back as it is: a user's own JSON must keep all its fields.
function unwrapWorkspaceFile(line) {
  try {
    const { url, content } = JSON.parse(line);
    return url.startsWith("hydradb://workspace/") && content.text.trim() ? content.text : line;
  } catch {
    return line;
  }
}

const TABLE_OMITTED = "[table omitted: credential column]";
const MARKDOWN_TABLE = /^(\|[^\n]+\|)[ \t]*\n[ \t]*\|[ :|-]+\|[ \t]*(?:\n[ \t]*\|[^\n]*)*/gm;

function redactPromptTables(text, records) {
  const cellValues = (value) => value == null ? [] : typeof value === "object"
    ? Object.values(value).flatMap(cellValues)
    : [String(value)].filter(Boolean);
  const values = [...new Set((Array.isArray(records) ? records : []).flatMap((record) =>
    Object.entries(record || {}).flatMap(([key, value]) => isCredentialKey(key) ? cellValues(value) : [])
  ))];
  const splitRow = (row) => row.split(/(?<!\\)\|/);
  const cellText = (cell) => cell.replace(/\\([\\|_*`])/g, "$1").trim();
  const safe = text.replace(MARKDOWN_TABLE, (table) => {
    const [header, divider, ...rows] = table.split("\n");
    const unsafe = new Set();
    splitRow(header).forEach((cell, i) => {
      if (isCredentialKey(cellText(cell).replace(/[*`]/g, "").replace(/\s*\([^()]*\)\s*$/, ""))) unsafe.add(i);
    });
    const data = rows.map(splitRow);
    if (values.length) for (const row of data) row.forEach((cell, i) => {
      if (values.includes(cellText(cell))) unsafe.add(i);
    });
    if (!unsafe.size) return table;
    return [header, divider, ...data.map((row) => row.map((cell, i) => unsafe.has(i) ? " [REDACTED] " : cell).join("|")),
      "[table credential cells redacted]"].join("\n");
  });
  if (!values.length || safe !== text) return safe;
  const withoutSection = safe.replace(/^## Table query\b[^\n]*(?:\n(?!## )[^\n]*)*/gm, TABLE_OMITTED);
  if (withoutSection !== safe) return withoutSection;
  return values.sort((a, b) => b.length - a.length).reduce((body, value) =>
    body.split(value).join("[REDACTED:credential-table-value]"), withoutSection
  );
}

function redactPromptText(text, chunks) {
  const resultStarts = (prompt) => {
    let offset = 0;
    const starts = [0];
    for (const part of splitServerPrompt(prompt, chunks)) {
      if (part.isResult && offset) starts.push(offset);
      offset += part.text.length;
    }
    return starts;
  };
  const starts = resultStarts(text);
  const complete = redactPrivateKeyBlocks(text, (start, end) => !starts.some((offset) => start < offset && offset < end));
  const boundaries = resultStarts(complete);
  return boundaries.map((start, i) => redactPartialPrivateKey(redactSecrets(complete.slice(start, boundaries[i + 1])))).join("");
}

// HydraDB's own Markdown rendering of the whole result, made to be put in a prompt as it is.
function normalizeLlmPrompt(response, chunks, query) {
  if (typeof response?.llm_prompt !== "string") {
    return "";
  }
  const prompt = normalizeText(response.llm_prompt).trim();
  if (!chunks.length && typeof query === "string" &&
      prompt === `# Instructions\n\nThis is the response markdown for the query: ${normalizeText(query)}\n\nNo results found for this query.`) {
    return "";
  }
  const text = prompt
    // The user's message is in the prompt already; do not repeat a long one here.
    .replace(/^(This is the response markdown for the query: .{400}).+$/m, "$1...")
    .replace(/^\{.*"hydradb:\/\/workspace\/.*\}$/gm, unwrapWorkspaceFile);
  return redactPromptText(redactPromptTables(text, response.tabular_data?.records), chunks);
}

// Reads the historical snake_case retrieval shape. Its input already arrives
// snake_cased: recall flows through the wrapper's single normalization seam
// (scripts/lib/hydra/), which unwraps and snake_cases every SDK response, and
// the check/golden fixtures are authored snake_case. The polymorphic normalizer
// is otherwise kept verbatim — it still tolerates the many v1 field spellings.
export function normalizeRetrievalResponse(response, query) {
  const rawChunks = response?.chunks || response?.results || response?.context || [];
  const chunks = Array.isArray(rawChunks)
    ? rawChunks
        .map((chunk) => normalizeChunk(chunk))
        .filter((chunk) => chunk.text)
    : [];

  const graphContext = {
    queryPathsDetailed: extractDetailedQueryPaths(response),
    chunkRelations: Array.isArray(response?.graph_context?.chunk_relations)
      ? response.graph_context.chunk_relations
          .map((entry) => sanitizeChunkRelation(entry))
          .filter(Boolean)
          .slice(0, 12)
      : [],
    chunkIdToGroupIds: sanitizeChunkIdToGroupIds(response?.graph_context?.chunk_id_to_group_ids)
  };

  const llmPrompt = normalizeLlmPrompt(response, chunks, query);
  return {
    chunks,
    ...(response?.warnings?.length ? { warnings: redactStructured(response.warnings) } : {}),
    queryPaths: extractQueryPaths(response),
    graphContext,
    additionalContext: sanitizeAdditionalContextMap(
      response?.additional_context || response?.additionalContext
    ),
    ...(llmPrompt ? { llmPrompt } : {})
  };
}

export class HydraClient {
  constructor({
    apiKey,
    tenantId,
    subTenantId,
    baseUrl = DEFAULT_API_BASE,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
    // Test seams only (never set in production): inject a capturing fetch or a
    // spy SDK client so wire-level tests need no network. Forwarded verbatim.
    fetch: fetchImpl,
    sdkClient,
    // Billing refusals kept between hook runs (see createHydraWrapper).
    billingBlocks,
    onBillingChange,
    skipWhileBlocked
  } = {}) {
    // Kept as public fields: plugin code duck-types tenantId/subTenantId
    // (workspace-sync.mjs) and other call sites read them directly.
    this.tenantId = tenantId;
    this.subTenantId = subTenantId;
    this.requestTimeoutMs = requestTimeoutMs;
    this.writeTimeoutMs = writeTimeoutMs;
    // All wire I/O now flows through the canonical wrapper over the vendored SDK.
    this._hydra = createHydraWrapper({
      apiKey,
      tenantId,
      subTenantId,
      baseUrl,
      requestTimeoutMs,
      writeTimeoutMs,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(sdkClient ? { sdkClient } : {}),
      billingBlocks,
      onBillingChange,
      skipWhileBlocked
    });
  }

  billingBlock(surface) {
    return this._hydra.billingBlock(surface);
  }

  refusedInThisRun(surface) {
    return this._hydra.refusedInThisRun(surface);
  }

  async recallMemories(query, options = {}) {
    return normalizeRetrievalResponse(
      await this._hydra.context.query(
        {
          query,
          kind: "memory",
          mode: options.mode || "fast",
          maxResults: options.maxResults || 6,
          alpha: 0.8,
          recencyBias: options.recencyBias ?? 0,
          graphContext: options.graphContext ?? true
        },
        { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs }
      ),
      query
    );
  }

  async recallKnowledge(query, options = {}) {
    return normalizeRetrievalResponse(
      await this._hydra.context.query(
        {
          query,
          kind: "knowledge",
          mode: options.mode || "fast",
          maxResults: options.maxResults || 6,
          alpha: 0.8,
          recencyBias: options.recencyBias ?? 0,
          graphContext: options.graphContext ?? true
        },
        { timeoutMs: options.timeoutMs ?? this.requestTimeoutMs }
      ),
      query
    );
  }

  async addMemories(memories, options = {}) {
    // Reconcile the per-item outcome against each source_id so a partially
    // failed batch is not recorded as fully stored.
    const requestedIds = (memories || []).map((item) => item.source_id).filter(Boolean);
    const data = await this._hydra.context.ingest(
      {
        kind: "memory",
        memories: JSON.stringify(memories),
        upsert: options.upsert ?? true
      },
      { timeoutMs: options.timeoutMs ?? this.writeTimeoutMs }
    );
    return { ...classifyIngestion(requestedIds, data), data };
  }

  async addTextMemory(text, options = {}) {
    const infer = options.infer ?? true;
    return this.addMemories(
      [
        {
          text,
          infer,
          is_markdown: options.isMarkdown ?? false,
          title: options.title || undefined,
          user_name: options.userName || undefined,
          custom_instructions:
            infer ? options.customInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS : undefined,
          source_id: options.sourceId || undefined
        }
      ],
      { upsert: options.upsert ?? true }
    );
  }

  async addConversationMemory(userText, assistantText, options = {}) {
    return this.addMemories(
      [
        {
          user_assistant_pairs: [
            {
              user: userText,
              assistant: assistantText
            }
          ],
          infer: true,
          user_name: options.userName || undefined,
          custom_instructions:
            options.customInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
          source_id: options.sourceId || undefined
        }
      ],
      { upsert: options.upsert ?? true }
    );
  }

  async uploadKnowledge(appKnowledge) {
    // DX-G-002 fix: knowledge ingests via the SDK's multipart context.ingest,
    // carrying the structured items in `appKnowledge` (a JSON string). That is
    // multipart with a top-level tenant_id and preserves each item's
    // client-assigned `id` verbatim — never the old JSON `{app_knowledge:[…]}`
    // body, and never a v1 `app_sources` field.
    const requestedIds = (appKnowledge || []).map((item) => item.id).filter(Boolean);
    const data = await this._hydra.context.ingest(
      {
        kind: "knowledge",
        appKnowledge: JSON.stringify(appKnowledge)
      },
      { timeoutMs: this.writeTimeoutMs }
    );
    return { ...classifyIngestion(requestedIds, data), data };
  }

  // Returns { deletedIds, failedIds, data }: which ids the server confirmed
  // deleted vs. which it did not. The caller reconciles per id — dropping tracked
  // state only for confirmed deletes and retaining the rest for retry — instead
  // of treating a batched delete as an all-or-nothing success (the second silent
  // bug, where a no-op/partial delete dropped state for context still stored).
  async deleteMemories(memoryIds, options = {}) {
    const ids = (memoryIds || []).filter(Boolean);
    if (!ids.length) {
      return { deletedIds: [], failedIds: [] };
    }
    return this._hydra.context.delete(
      { ids, kind: "memory" },
      { timeoutMs: options.timeoutMs ?? this.writeTimeoutMs }
    );
  }

  async deleteMemory(memoryId, options = {}) {
    if (!memoryId) {
      return { deletedIds: [], failedIds: [] };
    }
    return this.deleteMemories([memoryId], options);
  }

  async deleteKnowledge(ids, options = {}) {
    const knowledgeIds = (Array.isArray(ids) ? ids : []).filter(Boolean);
    if (!knowledgeIds.length) {
      return { deletedIds: [], failedIds: [] };
    }
    return this._hydra.context.delete(
      { ids: knowledgeIds, kind: "knowledge" },
      { timeoutMs: options.timeoutMs ?? this.writeTimeoutMs }
    );
  }
}

// A billing refusal reads once even when memory and knowledge both hit it, and
// a call skipped because of an earlier refusal adds nothing: that refusal was
// already reported.
export function combineRecallErrors(results) {
  const messages = results
    .filter((entry) => entry.status === "rejected")
    .filter((entry) => !(entry.reason instanceof HydraBillingError && entry.reason.skipped))
    .map((entry) => coerceErrorMessage(entry.reason));
  return [...new Set(messages)];
}
