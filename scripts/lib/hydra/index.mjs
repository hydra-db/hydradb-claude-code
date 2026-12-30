// The canonical HydraDB wrapper (CONTRACT §2). It owns the exact-pinned SDK —
// imported from the committed, self-contained vendored bundle so the plugin
// runtime needs no node_modules — and exposes the canonical vocabulary, mapping
// each method to whatever the current SDK calls it. This layer is the firewall
// between the SDK's summary-text-derived method names and the plugin.
//
// Responsibilities (CONTRACT §2 rules): exact pin (the bundle is built from a
// pinned devDependency), unwrap the HandlerEnvelope by checking its shape,
// supply token/base_url/database/collection from config, translate SDK errors
// into plain Errors the plugin already understands, cap retries under the hook
// budgets, and send API-Version: 2 (the SDK does this).

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { HydraDBClient, HydraDBError, HydraDBTimeoutError } from "../../vendor/hydradb-sdk.mjs";
import { redactSecrets, registerSecret } from "../sanitize.mjs";

const DEFAULT_API_BASE = "https://api.hydradb.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_WRITE_TIMEOUT_MS = 15000;

// Every request names this plugin, so the API counts it as plugin traffic and not as the SDK's.
const { version } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
const CLIENT_HEADERS = { "X-HydraDB-Client": `hydradb-claude-code/${version}` };

// Recall failures must degrade, never hang a hook. A retrying SDK inside a 20s
// UserPromptSubmit/Stop budget turns a fast failure into a hook timeout, so we
// cap retries at zero and let a single attempt run under the per-call timeout.
const MAX_RETRIES = 0;

// A plain Error type so nothing downstream has to know about SDK exception
// classes (CONTRACT §2 rule 4).
export class HydraWrapperError extends Error {
  constructor(message) {
    super(message);
    this.name = "HydraWrapperError";
  }
}

// A billing refusal: the API answered 402 because the workspace needs a plan
// (PLAN_LIMITED, or the old FREE_PLAN_DEPRECATED) or used a daily allowance
// (DAILY_READ_LIMIT, DAILY_LIMIT). Retrying never helps: a plan refusal holds
// until the workspace pays, a daily one until `resetsAt`. `skipped` is true when
// the call was not sent because an earlier refusal still holds.
export class HydraBillingError extends HydraWrapperError {
  constructor(refusal, { skipped = false } = {}) {
    super(refusal.message);
    this.name = "HydraBillingError";
    this.code = refusal.code;
    this.upgradeUrl = refusal.upgradeUrl;
    this.resetsAt = refusal.resetsAt;
    this.skipped = skipped;
    // One item of a batch the API otherwise answered: the workspace is not refused.
    this.perItem = Boolean(refusal.perItem);
  }
}

export const DEFAULT_UPGRADE_URL = "https://app.hydradb.com/upgrade";
const PLAN_CODES = new Set(["PLAN_LIMITED", "FREE_PLAN_DEPRECATED"]);
const DAILY_CODES = new Set(["DAILY_READ_LIMIT", "DAILY_LIMIT"]);

// How long background calls stay off after a plan refusal before one call
// checks again, so the plugin picks up a paid plan without being restarted.
export const PLAN_RECHECK_MS = 60 * 60 * 1000;

function pick(source, ...keys) {
  for (const key of keys) {
    if (source && typeof source === "object" && source[key] != null && source[key] !== "") {
      return source[key];
    }
  }
  return undefined;
}

/**
 * Read a 402 billing refusal from a status and response body.
 * @param status number - the HTTP status
 * @param body object|string - the response body as sent
 * @return object|null - { code, message, upgradeUrl, resetsAt } or null when it is not one
 */
export function parseBillingRefusal(status, body) {
  if (status !== 402) {
    return null;
  }
  let parsed = body;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  const detail = parsed?.detail && typeof parsed.detail === "object" ? parsed.detail : {};
  const details = parsed?.error?.details && typeof parsed.error.details === "object" ? parsed.error.details : {};
  const code = pick(parsed?.error, "code") ?? pick(detail, "error_code", "errorCode");
  if (!PLAN_CODES.has(code) && !DAILY_CODES.has(code)) {
    return null;
  }
  const field = (...keys) => pick(detail, ...keys) ?? pick(details, ...keys);
  const upgradeUrl = String(field("upgrade_url", "upgradeUrl") ?? DEFAULT_UPGRADE_URL);
  if (PLAN_CODES.has(code)) {
    return planRefusal(code, upgradeUrl);
  }
  const resetsAt = String(field("resets_at", "resetsAt") ?? "");
  const counter = field("counter") ?? "request";
  return {
    code,
    upgradeUrl,
    resetsAt,
    message: `Daily ${counter} limit reached (${field("used") ?? "?"}/${field("limit") ?? "?"}); resets at ${resetsAt}`
  };
}

export function planRefusal(code = "PLAN_LIMITED", upgradeUrl = DEFAULT_UPGRADE_URL) {
  return {
    code,
    upgradeUrl,
    resetsAt: null,
    message: `Your HydraDB workspace is read-only until you add a plan: ${upgradeUrl}`
  };
}

function coerceBody(body) {
  if (body == null) {
    return "";
  }
  if (typeof body === "string") {
    return body;
  }
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

function queryDiagnostic(body) {
  const message = [body?.error?.message, body?.detail?.message, body?.message]
    .find((value) => typeof value === "string" && value.trim());
  return message ? redactSecrets(message).replace(/\s+/g, " ").trim().slice(0, 160) : "";
}

// The SDK aborts a request that outlives timeoutInSeconds with this reason and
// raises it as a plain HydraDBError whose cause is the string, not as a
// HydraDBTimeoutError.
const SDK_TIMEOUT_REASON = "timeout";

// A transport failure has no status or body; its cause chain says what happened
// (undici: "fetch failed" -> "other side closed" with code UND_ERR_SOCKET).
function describeCauses(error) {
  const parts = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const text = cause.code ? `${cause.message} (${cause.code})` : cause.message;
    if (text && !parts.includes(text)) {
      parts.push(text);
    }
  }
  return parts.join(": ");
}

// Error codes that mean no connection to the API could be opened at all: refused, no DNS
// answer, no route, or a connect that timed out. The cause chain carries them.
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT"
]);

function isUnreachable(error) {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (UNREACHABLE_CODES.has(cause.code)) {
      return true;
    }
  }
  return false;
}

function translateError(error, label, timeoutMs) {
  if (error instanceof HydraWrapperError) {
    return error;
  }
  if (error instanceof HydraDBTimeoutError || (error instanceof HydraDBError && error.cause === SDK_TIMEOUT_REASON)) {
    return new HydraWrapperError(`${label} timed out after ${timeoutMs}ms`);
  }
  if (error instanceof HydraDBError && error.statusCode == null && error.body == null) {
    return new HydraWrapperError(redactSecrets(`${label} failed: ${describeCauses(error) || "no response"}`));
  }
  const refusal = error instanceof HydraDBError ? parseBillingRefusal(error.statusCode, error.body) : null;
  if (refusal) {
    return new HydraBillingError(refusal);
  }
  if (error instanceof HydraDBError) {
    const status = error.statusCode != null ? ` with ${error.statusCode}` : "";
    if (label === "/query") {
      const diagnostic = queryDiagnostic(error.body);
      return new HydraWrapperError(`${label} failed${status}${diagnostic ? `: ${diagnostic}` : ""}`);
    }
    const body = coerceBody(error.body);
    return new HydraWrapperError(redactSecrets(`${label} failed${status}${body ? `: ${body}` : ""}`));
  }
  const message = error instanceof Error ? error.message : String(error);
  return new HydraWrapperError(redactSecrets(`${label} failed: ${message}`));
}

// The SDK deserializes the v2 wire response into camelCase (deletedCount,
// userMemoryDeleted, chunkContent, …) while the plugin's historical logic reads
// snake_case wire names. Recursively snake_case object keys so both the delete
// no-op detection here and the retrieval normalizer (which imports this) can
// read one spelling. Idempotent on already-snake_case input; values untouched.
export function snakeCaseKeys(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => snakeCaseKeys(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
        snakeCaseKeys(entry)
      ])
    );
  }
  return value;
}

// THE single normalization seam. Every wrapper method funnels its result
// through here: unwrap HandlerEnvelope{data,success,meta} → data (by shape,
// CONTRACT §2 rule 2 — never assumed), then snake_case the keys. The SDK
// deserializes EVERY v2 response to camelCase; doing the camelCase→snake_case
// conversion once, here, means every downstream reader (the retrieval
// normalizer, the delete no-op check, and any future caller) sees the plugin's
// historical snake_case shape and needs no per-site handling.
function unwrapAndNormalize(value) {
  const data =
    value && typeof value === "object" && "data" in value && ("success" in value || "meta" in value)
      ? value.data
      : value;
  return snakeCaseKeys(data);
}

// Envelope-level success flag. `success` is spelled the same in camelCase and
// snake_case, so this reads the raw envelope directly.
function isEnvelopeSuccessFalse(value) {
  return Boolean(value && typeof value === "object" && "success" in value && value.success === false);
}

// A 200 is a HydraDB result only when it carries the field its route answers
// with: the server always sends `chunks` for /query and `results` for ingest and
// delete. `{}`, a proxy's HTML page, and the SDK's own descriptor for a non-JSON
// 200 ({ok:false,error:{reason:"non-json",raw_body}}, which it returns as the
// body instead of throwing) are not, and reading them as an empty success would
// lose a write or report an outage as an empty database.
function requireResult(label, data, isResult) {
  if (data && typeof data === "object" && isResult(data)) {
    return data;
  }
  if (label === "/query") {
    const diagnostic = queryDiagnostic(data);
    throw new HydraWrapperError(`${label} returned a response that is not a HydraDB result${diagnostic ? `: ${diagnostic}` : ""}`);
  }
  throw new HydraWrapperError(
    redactSecrets(`${label} returned a response that is not a HydraDB result: ${coerceBody(data).slice(0, 300)}`)
  );
}

// Deletion is inherently PER ID: a batched delete can return a mix of deleted
// and not-deleted items, so a whole-batch success/no-op question is the wrong
// shape. Given the requested ids and the (seam-normalized) delete response,
// return exactly which ids the server CONFIRMS were deleted; every other
// requested id is a failure the caller must retain and retry. Derived from the
// SDK delete type (HandlerEnvelopeSourcesMemoryDeleteResponse):
//   envelope.success / data.success  → boolean (false ⇒ nothing deleted)
//   data.results[].deleted           → per-item boolean, AUTHORITATIVE whenever
//                                       the array is present (even when empty)
//   data.deleted_count / user_memory_deleted → integers, mapped all-or-none only
//                                       when there is no per-item results array
// Counts are integers (0 = no match), so they are compared with `=== 0` / `>=`,
// never `=== false`. This one classification subsumes all-success, all-fail,
// partial/mixed, numeric-zero, per-item-error, and missing-field responses.
// A per-item delete error meaning the id is already absent. Deletion is
// idempotent: the caller's postcondition ("this id is no longer stored") holds,
// so this is a terminal success, not a retryable failure. Without this, a source
// the server already removed is retried on every full sync forever, and its
// tracked state is never dropped.
const ALREADY_ABSENT_ERROR = /not\s*found|does\s*not\s*exist|no\s*such|already\s*deleted/i;

function isAlreadyAbsent(result) {
  return typeof result?.error === "string" && ALREADY_ABSENT_ERROR.test(result.error);
}

function classifyDeletion(requestedIds, envelope, data) {
  const all = { deletedIds: [...requestedIds], failedIds: [] };
  const none = { deletedIds: [], failedIds: [...requestedIds] };
  if (!requestedIds.length) {
    return { deletedIds: [], failedIds: [] };
  }
  // Per-item detail wins over the batch-level rollup. `success` is a rollup: the
  // server reports success:false when ANY id in the batch was not deleted, which
  // includes a batch whose ids were all already absent. Checking the rollup first
  // would discard the per-item reasons that distinguish "failed" from "already
  // gone", so the results array is classified before the rollup is consulted.
  if (Array.isArray(data.results)) {
    // Confirm ids explicitly deleted:true, plus ids the server reports as
    // already absent — both leave the id not stored, which is what was asked.
    const confirmed = new Set(
      data.results
        .filter((r) => r && r.id != null && (r.deleted === true || isAlreadyAbsent(r)))
        .map((r) => String(r.id))
    );
    return {
      deletedIds: requestedIds.filter((id) => confirmed.has(String(id))),
      failedIds: requestedIds.filter((id) => !confirmed.has(String(id)))
    };
  }
  if (isEnvelopeSuccessFalse(envelope) || data.success === false) {
    return none;
  }
  // No per-item detail: fall back to the integer counts, all-or-none. A count
  // that covers every requested id confirms all; a zero or partial count that
  // cannot be attributed to specific ids confirms none (retain + retry).
  const count = Number(data.deleted_count ?? data.user_memory_deleted);
  return count >= requestedIds.length ? all : none;
}

// Items the starter credit could not pay for (error_code PLAN_LIMITED in a
// 200 answer), with the server's own text for each. Retrying such an item never
// helps, but other items, or a smaller one, may still fit the remaining credit,
// so this refuses the item and never the workspace.
function planLimitedItems(data) {
  if (!Array.isArray(data?.results)) {
    return [];
  }
  return data.results
    .filter((r) => r && r.id != null && r.error_code === "PLAN_LIMITED")
    .map((r) => ({ id: String(r.id), message: typeof r.error === "string" && r.error ? r.error : planRefusal().message }));
}

/**
 * Split requested ids into accepted and failed from the per-item ingest results.
 * @param requestedIds string[] - ids submitted in this batch
 * @param data object - normalized ingest response envelope
 * @return object - { acceptedIds, failedIds }; unconfirmed items stay failed for retry
 */
export function classifyIngestion(requestedIds, data = {}) {
  const ids = (requestedIds || []).map((id) => String(id));
  if (!ids.length) {
    return { acceptedIds: [], failedIds: [], refused: [] };
  }
  const results = Array.isArray(data.results) ? data.results : [];
  // Accept an id only when a result confirms it without a failure signal; an id
  // missing from the results (all of them, for an empty list) is unconfirmed and
  // stays failed for retry rather than being counted as stored.
  const confirmed = new Set(
    results
      .filter((r) => r && r.id != null && !(r.status === "failed" || r.error || r.error_code))
      .map((r) => String(r.id))
  );
  const accepted = data.success === false ? [] : ids.filter((id) => confirmed.has(id));
  const acceptedSet = new Set(accepted);
  return {
    acceptedIds: accepted,
    failedIds: ids.filter((id) => !acceptedSet.has(id)),
    // Failed ids the starter credit could not pay for: never retry these.
    refused: planLimitedItems(data).filter((item) => ids.includes(item.id))
  };
}

export function createHydraWrapper({
  apiKey,
  tenantId,
  subTenantId,
  baseUrl = DEFAULT_API_BASE,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
  // Injectable for conformance/HTTP tests; production builds the real client.
  sdkClient,
  fetch: fetchImpl,
  // Billing refusals already recorded, keyed by surface ("read" | "write"), and
  // a callback told whenever they change, so a caller can keep them between
  // processes. With skipWhileBlocked, a call whose surface is refused is not
  // sent until the refusal's `until` passes (background hooks); without it the
  // call is sent and a success clears the refusal (commands the user runs).
  billingBlocks,
  onBillingChange,
  skipWhileBlocked = false
} = {}) {
  registerSecret(apiKey);
  const database = tenantId || "";
  const collection = subTenantId ?? "";

  // Construct the SDK client lazily and defensively: a throw at construction
  // must never propagate into a hook. If it fails, calls translate the failure
  // like any other SDK error (and recall's allSettled degrades gracefully).
  let client = sdkClient ?? null;
  let constructionError = null;
  if (!client) {
    try {
      client = new HydraDBClient({
        token: apiKey,
        baseUrl: baseUrl.replace(/\/+$/g, ""),
        maxRetries: MAX_RETRIES,
        headers: CLIENT_HEADERS,
        ...(fetchImpl ? { fetch: fetchImpl } : {})
      });
    } catch (error) {
      constructionError = error;
    }
  }

  function requestOptions(timeoutMs) {
    return { timeoutInSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)), maxRetries: MAX_RETRIES };
  }

  // Set by the first call that could not connect. A hook runs several calls (recall reads memory
  // and knowledge, a sync sends batch after batch); once the API is unreachable, the rest fail at
  // once with the same reason instead of each waiting for its own connect timeout.
  let unreachable = null;

  // Surfaces refused during this process: its later calls there are not sent
  // either, so a sync of many batches stops at the first refusal.
  const refusedHere = new Set();
  const blocks = { ...(billingBlocks && typeof billingBlocks === "object" ? billingBlocks : {}) };

  // `change` says exactly what moved, so a caller keeping the refusals can apply
  // it alone: { surfaces, set: block } or { surfaces, cleared: the block this
  // call saw when it started }.
  function billingChanged(fresh, change) {
    try {
      onBillingChange?.({ ...blocks }, fresh, change);
    } catch {
      // Keeping the refusal is best effort; the call's outcome stands.
    }
  }

  // A refusal stops calls on the surface it came from. A plan refusal on a read
  // means nothing at all is allowed, so it stops writes too.
  function recordRefusal(error, surface) {
    const now = Date.now();
    const daily = error.resetsAt != null;
    const resetsAt = daily ? Date.parse(error.resetsAt) : NaN;
    const until = new Date(daily && !Number.isNaN(resetsAt) ? resetsAt : now + PLAN_RECHECK_MS).toISOString();
    const block = { code: error.code, message: error.message, upgradeUrl: error.upgradeUrl, resetsAt: error.resetsAt, until, since: new Date(now).toISOString() };
    const surfaces = !daily && surface === "read" ? ["read", "write"] : [surface];
    const fresh = surfaces.some((name) => !blocks[name] || blocks[name].code !== block.code);
    for (const name of surfaces) {
      blocks[name] = block;
      refusedHere.add(name);
    }
    billingChanged(fresh ? block : null, { surfaces, set: block });
  }

  async function call(label, timeoutMs, invoke, surface = "read") {
    if (constructionError) {
      throw translateError(constructionError, label, timeoutMs);
    }
    if (unreachable) {
      throw new HydraWrapperError(`${label} skipped: ${unreachable}`);
    }
    const held = blocks[surface];
    if ((skipWhileBlocked || refusedHere.has(surface)) && held && Date.parse(held.until) > Date.now()) {
      throw new HydraBillingError(held, { skipped: true });
    }
    let result;
    try {
      result = await invoke();
    } catch (error) {
      const translated = translateError(error, label, timeoutMs);
      if (isUnreachable(error)) {
        unreachable = translated.message;
      }
      if (translated instanceof HydraBillingError) {
        recordRefusal(translated, surface);
      }
      throw translated;
    }
    // Clear only the refusal this call saw when it started: a sibling call in
    // flight (memory and knowledge recall run together) may have just recorded
    // a newer one, which a success here says nothing about.
    if (held && blocks[surface] === held) {
      delete blocks[surface];
      billingChanged(null, { surfaces: [surface], cleared: held });
    }
    return result;
  }

  // Scope every context call to the configured database/collection (canonical).
  function contextScope() {
    const scope = { database };
    if (collection !== "") {
      scope.collection = collection;
    }
    return scope;
  }

  const context = {
    async query(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      const request = {
        ...contextScope(),
        query: args.query,
        ...(args.kind ? { type: args.kind } : {}),
        ...(args.operator ? { operator: args.operator } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
        ...(args.maxResults != null ? { maxResults: args.maxResults } : {}),
        ...(args.alpha != null ? { alpha: args.alpha } : {}),
        ...(args.recencyBias != null ? { recencyBias: args.recencyBias } : {}),
        ...(args.graphContext != null ? { graphContext: args.graphContext } : {})
      };
      const envelope = await call("/query", timeoutMs, () => client.query(request, requestOptions(timeoutMs)));
      if (isEnvelopeSuccessFalse(envelope)) {
        const message = queryDiagnostic(envelope);
        throw new HydraWrapperError(`/query failed: ${message || "the server reported failure"}`);
      }
      const data = requireResult(
        "/query",
        unwrapAndNormalize(envelope),
        (data) => Array.isArray(data.chunks) || data.chunks === null
      );
      const warnings = [];
      for (const list of [data.warnings, snakeCaseKeys(envelope?.meta?.warnings)]) {
        if (!Array.isArray(list)) continue;
        for (const warning of list) {
          if (!warnings.some((earlier) => isDeepStrictEqual(earlier, warning))) warnings.push(warning);
        }
      }
      return warnings.length ? { ...data, warnings } : data;
    },

    async ingest(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? writeTimeoutMs;
      // Ingest carries a top-level tenant_id (one of the DX-G-002 defects) and
      // the SAME canonical `collection` that delete uses, so an ingest and a
      // later delete resolve to the identical scope (the server filters delete
      // on database + collection; a mismatched scope silently deletes nothing).
      // Knowledge sources travel in `appKnowledge` (a JSON string of structured
      // items) which preserves each item's client-assigned `id` verbatim;
      // `app_sources` is a v1-only field and is never sent.
      const request = {
        database,
        tenantId: database,
        ...(collection !== "" ? { collection } : {}),
        ...(args.kind ? { type: args.kind } : {}),
        ...(args.appKnowledge != null ? { appKnowledge: args.appKnowledge } : {}),
        ...(args.memories != null ? { memories: args.memories } : {}),
        ...(args.documents != null ? { documents: args.documents } : {}),
        ...(args.upsert != null ? { upsert: String(args.upsert) } : {})
      };
      return requireResult(
        "/context/ingest",
        unwrapAndNormalize(
          await call("/context/ingest", timeoutMs, () => client.context.ingest(request, requestOptions(timeoutMs)), "write")
        ),
        (data) => "results" in data
      );
    },

    async list(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      const request = { ...contextScope(), ...(args.kind ? { type: args.kind } : {}) };
      return unwrapAndNormalize(
        await call("/context/list", timeoutMs, () => client.context.list(request, requestOptions(timeoutMs)))
      );
    },

    async inspect(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      const request = { ...contextScope(), id: args.id, ...(args.mode ? { mode: args.mode } : {}) };
      return unwrapAndNormalize(
        await call("/context/inspect", timeoutMs, () => client.context.inspect(request, requestOptions(timeoutMs)))
      );
    },

    // Per-source indexing progress — renamed away from the overloaded `status`.
    async ingestionStatus(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      const request = { ...contextScope(), ...(args.ids ? { ids: args.ids } : {}) };
      return unwrapAndNormalize(
        await call("/context/status", timeoutMs, () => client.context.status(request, requestOptions(timeoutMs)))
      );
    },

    async relations(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      const request = { ...contextScope(), ...(args.id ? { id: args.id } : {}) };
      return unwrapAndNormalize(
        await call("/context/relations", timeoutMs, () => client.context.relations(request, requestOptions(timeoutMs)))
      );
    },

    // One delete path for memory and knowledge. Deletion is reconciled PER ID:
    // this returns which requested ids the server confirms were deleted, plus
    // the ids it did NOT (failed, no-op, per-item error, or unattributable) —
    // which the caller must retain and retry rather than drop. A batched delete
    // that partially succeeds no longer resolves as an all-or-nothing success.
    // Transport/SDK errors still throw (via `call`); only the logical outcome is
    // returned. Returns { deletedIds, failedIds, data } (data = raw response).
    async delete(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? writeTimeoutMs;
      const requestedIds = Array.isArray(args.ids) ? args.ids : [];
      const request = {
        ...contextScope(),
        ids: args.ids,
        ...(args.kind ? { type: args.kind } : {})
      };
      const envelope = await call("/context (delete)", timeoutMs, () =>
        client.context.delete(request, requestOptions(timeoutMs)),
        "write"
      );
      const data = requireResult(
        "/context (delete)",
        unwrapAndNormalize(envelope),
        (data) => Array.isArray(data.results) || data.deleted_count !== undefined || data.user_memory_deleted !== undefined
      );
      const { deletedIds, failedIds } = classifyDeletion(requestedIds, envelope, data);
      return { deletedIds, failedIds, data };
    }
  };

  // databases.* operate on an explicit target database, not the configured scope.
  const databases = {
    async create(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? writeTimeoutMs;
      const request = { database: args.database, ...(args.extra || {}) };
      return unwrapAndNormalize(
        await call("/databases (create)", timeoutMs, () => client.databases.create(request, requestOptions(timeoutMs)), "write")
      );
    },
    async delete(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? writeTimeoutMs;
      return unwrapAndNormalize(
        await call("/databases (delete)", timeoutMs, () =>
          client.databases.delete({ database: args.database }, requestOptions(timeoutMs)),
          "write"
        )
      );
    },
    async list(opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      return unwrapAndNormalize(
        await call("/databases", timeoutMs, () => client.databases.list(requestOptions(timeoutMs)))
      );
    },
    async collections(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      return unwrapAndNormalize(
        await call("/databases/collections", timeoutMs, () =>
          client.databases.collections({ database: args.database }, requestOptions(timeoutMs))
        )
      );
    },
    async stats(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      return unwrapAndNormalize(
        await call("/databases/stats", timeoutMs, () =>
          client.databases.stats({ database: args.database }, requestOptions(timeoutMs))
        )
      );
    },
    // Infra provisioning readiness — renamed away from the overloaded `status`.
    async readiness(args = {}, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
      return unwrapAndNormalize(
        await call("/databases/status", timeoutMs, () =>
          client.databases.status({ database: args.database }, requestOptions(timeoutMs))
        )
      );
    }
  };

  return {
    // The refusal that stops calls on `surface` now, or null.
    billingBlock(surface) {
      const held = blocks[surface];
      return held && Date.parse(held.until) > Date.now() ? held : null;
    },
    // The refusal a call in this process got on `surface`, or null.
    refusedInThisRun(surface) {
      return refusedHere.has(surface) ? blocks[surface] ?? null : null;
    },
    // Exposed as PROPERTIES: plugin code duck-types these as fields.
    tenantId: database,
    subTenantId: collection,
    context,
    databases
  };
}
