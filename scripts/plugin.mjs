#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { formatStatus, loadConfig, noApiKeyMessage, PROJECT_CONFIG_FILES } from "./lib/config.mjs";
import { buildHydraContextBlock, usesServerPrompt } from "./lib/context-format.mjs";
import { HOST } from "./lib/host.mjs";
import {
  combineRecallErrors,
  DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
  HydraClient
} from "./lib/hydra-client.mjs";
import { HydraBillingError } from "./lib/hydra/index.mjs";
import { redactSecrets, wasRedacted } from "./lib/sanitize.mjs";
import {
  addPendingSyncPaths,
  LockBusyError,
  readState,
  selectSession,
  takePendingSyncPaths,
  updateState,
  withWorkspaceSyncLock,
  writeState
} from "./lib/state.mjs";
import { extractPathsFromToolInput, syncWorkspace } from "./lib/workspace-sync.mjs";

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Tracked files a reconciling sync confirmed gone. writeState merges `files` with
// what is on disk, so these have to be named explicitly or they come straight
// back and the next sync tries to delete them again.
function removedPaths(summary) {
  return (summary?.deletedFiles || []).map((entry) => entry.filePath).filter(Boolean);
}

async function inferInlinePluginDataDir() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) {
    return "";
  }

  try {
    const manifestPath = path.join(pluginRoot, ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const pluginName =
      manifest && typeof manifest.name === "string" && manifest.name.trim()
        ? manifest.name.trim()
        : "";
    if (!pluginName) {
      return "";
    }

    const dataDir = path.join(os.homedir(), ".claude", "plugins", "data", `${pluginName}-inline`);
    return (await pathExists(dataDir)) ? dataDir : "";
  } catch {
    return "";
  }
}

async function fallbackDataDir(cwd) {
  if (process.env.CLAUDE_PLUGIN_DATA) {
    return process.env.CLAUDE_PLUGIN_DATA;
  }

  const inlineDataDir = await inferInlinePluginDataDir();
  if (inlineDataDir) {
    return inlineDataDir;
  }

  return path.join(cwd, ".hydradb-plugin-data");
}

function emitJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function emitHookContext(hookEventName, additionalContext) {
  emitJson({
    hookSpecificOutput: {
      hookEventName,
      additionalContext
    }
  });
}

async function appendDebugLog(dataDir, enabled, event, payload) {
  if (!enabled) {
    return;
  }

  try {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.appendFile(
      path.join(dataDir, "debug.log"),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        event,
        payload
      })}\n`,
      "utf8"
    );
  } catch {
    // Best-effort logging only.
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function extractVisibleText(value) {
  if (typeof value === "string") {
    return value.trim();
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractVisibleText(entry)).filter(Boolean).join("\n\n").trim();
  }

  if (value && typeof value === "object") {
    if (typeof value.text === "string" && (!value.type || value.type === "text")) {
      return value.text.trim();
    }
    if (Array.isArray(value.content)) {
      return extractVisibleText(value.content);
    }
    if (typeof value.content === "string") {
      return value.content.trim();
    }
    if (Array.isArray(value.parts)) {
      return extractVisibleText(value.parts);
    }
    if (value.message) {
      return extractVisibleText(value.message);
    }
    return "";
  }

  return "";
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// State writes started by a billing refusal; main waits for them before exiting.
const pendingWrites = [];

// Projects with different credentials share one data folder, so refusals are
// kept per API endpoint, database and key. The key is only ever hashed.
function billingScope(config) {
  const baseUrl = String(config.apiBaseUrl || "").replace(/\/+$/g, "");
  return digest(`${baseUrl}\n${config.tenantId || ""}\n${digest(String(config.apiKey || ""))}`).slice(0, 32);
}

function sameBlock(a, b) {
  return Boolean(a && b) && a.code === b.code && a.since === b.since;
}

// Keep a workspace's billing refusals in state.json, so the next hook (a new
// process) does not call the API again before the refusal can have changed.
// Only the surfaces this change names move, under the state lock, against what
// is on disk now: a set keeps a newer refusal another hook recorded, and a
// clear removes only the refusal the clearing call saw.
async function persistBillingChange(dataDir, scope, change) {
  await updateState(dataDir, (current) => {
    const all = current.billing && typeof current.billing === "object" && !Array.isArray(current.billing) ? { ...current.billing } : {};
    const mine = { ...(all[scope] || {}) };
    for (const surface of change.surfaces) {
      const onDisk = mine[surface];
      if (change.set) {
        if (!onDisk || !(Date.parse(onDisk.since) > Date.parse(change.set.since))) {
          mine[surface] = change.set;
        }
      } else if (sameBlock(onDisk, change.cleared)) {
        delete mine[surface];
      }
    }
    if (Object.keys(mine).length) {
      all[scope] = mine;
    } else {
      delete all[scope];
    }
    current.billing = all;
  });
}

// `background` is for hooks: they skip calls a recorded refusal still covers.
// Commands the user runs always call, so paying shows up at once.
async function getRuntime({ background = false } = {}) {
  const cwd = process.cwd();
  const dataDir = await fallbackDataDir(cwd);
  const configResult = await loadConfig(cwd, dataDir);
  const state = await readState(dataDir);
  const scope = billingScope(configResult.config);
  // A hook reports a refusal once, not per call: later calls are skipped
  // silently. A command reports it as its error instead.
  const reportRefusal = (refusal) => {
    if (!background) {
      return;
    }
    process.stderr.write(`[hydradb] ${refusal.message}\n`);
    pendingWrites.push(appendDebugLog(dataDir, configResult.config.debug, "billing-refusal", { code: refusal.code, message: refusal.message }));
  };
  const client = configResult.configured
    ? new HydraClient({
        baseUrl: configResult.config.apiBaseUrl,
        apiKey: configResult.config.apiKey,
        tenantId: configResult.config.tenantId,
        subTenantId: configResult.config.subTenantId,
        requestTimeoutMs: configResult.config.requestTimeoutMs,
        writeTimeoutMs: configResult.config.writeTimeoutMs,
        billingBlocks: state.billing?.[scope],
        skipWhileBlocked: background,
        onBillingChange: (_blocks, fresh, change) => {
          if (change) {
            pendingWrites.push(persistBillingChange(dataDir, scope, change).catch(() => {}));
          }
          if (fresh) {
            reportRefusal(fresh);
          }
        }
      })
    : null;

  return {
    cwd,
    dataDir,
    configResult,
    reportRefusal,
    state,
    client
  };
}

function currentSessionState(state, sessionId) {
  const existing = state.sessions[sessionId];
  if (existing && typeof existing === "object") {
    return existing;
  }
  const created = {};
  state.sessions[sessionId] = created;
  return created;
}

function appendTurn(session, turn, limit = 40) {
  const turns = Array.isArray(session.turns) ? session.turns : [];
  turns.push(turn);
  session.turns = turns.slice(-limit);
  session.turnsUpdatedAt = turn.savedAt || new Date().toISOString();
}

function resolveSessionId(args, state) {
  const explicit = args.find((arg) => !arg.startsWith("--")) || "";
  return explicit || state.lastSessionId || "";
}

function renderSessionTranscript(sessionId, session, workspaceName) {
  const turns = Array.isArray(session.turns) ? session.turns : [];
  const header = [
    `# Claude Code session`,
    ``,
    `session_id: ${sessionId}`,
    `workspace: ${workspaceName}`,
    `turn_count: ${turns.length}`
  ];

  const body = turns.flatMap((turn, index) => [
    ``,
    `## Turn ${index + 1}`,
    ``,
    `### User`,
    turn.user,
    ``,
    `### Assistant`,
    turn.assistant
  ]);

  return [...header, ...body].join("\n").trim();
}

function sessionMemorySourceId(sessionId) {
  return `claude-session:${sessionId}:memory`;
}

async function performRecall(client, config, query) {
  const tasks = [];

  if (config.searchMode === "memory" || config.searchMode === "both") {
    tasks.push(
      client.recallMemories(query, {
        maxResults: config.maxMemoryResults,
        mode: config.recallMode,
        graphContext: config.graphContext
      })
    );
  }

  if (config.searchMode === "knowledge" || config.searchMode === "both") {
    tasks.push(
      client.recallKnowledge(query, {
        maxResults: config.maxKnowledgeResults,
        mode: config.recallMode,
        graphContext: config.graphContext
      })
    );
  }

  const settled = await Promise.allSettled(tasks);
  const billing = settled.find((entry) => entry.status === "rejected" && entry.reason instanceof HydraBillingError);
  let nextIndex = 0;

  const memory =
    config.searchMode === "memory" || config.searchMode === "both"
      ? settled[nextIndex++]
      : {
          status: "fulfilled",
          value: { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} }
        };
  const knowledge =
    config.searchMode === "knowledge" || config.searchMode === "both"
      ? settled[nextIndex++]
      : {
          status: "fulfilled",
          value: { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} }
        };

  return {
    searchMode: config.searchMode,
    memory:
      memory.status === "fulfilled"
        ? memory.value
        : { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} },
    knowledge:
      knowledge.status === "fulfilled"
        ? knowledge.value
        : { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} },
    errors: combineRecallErrors([memory, knowledge]),
    billingError: billing ? billing.reason : null,
    allFailed: settled.every((entry) => entry.status === "rejected")
  };
}

const REST_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function privateDirectory(folder, create = false) {
  folder = path.resolve(folder);
  if (create) {
    await fs.mkdir(folder, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const info = await fs.lstat(folder);
  return info.isDirectory() && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o022)));
}

async function sessionOutputFolder(transcriptPath, sessionId) {
  if (!HOST.sessionOutputs || typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)
    || path.normalize(transcriptPath) !== transcriptPath || typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId)) {
    return "";
  }
  const configPath = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  if (!path.isAbsolute(configPath)) return "";

  try {
    const configDir = path.resolve(configPath);
    if (!await privateDirectory(configDir)) return "";
    const projects = path.join(await fs.realpath(configDir), "projects");
    const relative = [path.join(configDir, "projects"), projects]
      .map((root) => path.relative(root, transcriptPath))
      .find((entry) => !path.isAbsolute(entry) && entry !== ".." && !entry.startsWith(`..${path.sep}`));
    const [project, file, ...rest] = relative?.split(path.sep) || [];
    if (!project || file !== `${sessionId}.jsonl` || rest.length || !await privateDirectory(projects)) return "";
    const projectDir = path.join(projects, project);
    if (!await privateDirectory(projectDir)) return "";
    const transcript = await fs.lstat(path.join(projectDir, file)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (transcript && !transcript.isFile()) return "";
    const sessionDir = path.join(projectDir, sessionId);
    if (!await privateDirectory(sessionDir, true)) return "";
    const folder = path.join(sessionDir, HOST.sessionOutputs);
    return await privateDirectory(folder, true) ? folder : "";
  } catch {
    return "";
  }
}

/**
 * The recalled text for the model, no longer than `hostLimit`. When that leaves something out, the
 * whole text goes to a file that the block names. The file is in the host's folder for the session
 * when there is one (HOST.sessionOutputs), else for a week in the plugin's data folder.
 */
async function recallBlock(recall, { hostLimit, dataDir, transcriptPath, sessionId }) {
  const block = buildHydraContextBlock({ ...recall, hostLimit });
  const whole = buildHydraContextBlock({ ...recall, maxContextChars: null });
  if (block === whole || !(usesServerPrompt(recall.memory) || usesServerPrompt(recall.knowledge))) {
    return block;
  }

  const own = path.join(dataDir, "recall");
  const sessionFolder = await sessionOutputFolder(transcriptPath, sessionId);
  for (const folder of [sessionFolder, own].filter(Boolean)) {
    const restPath = path.join(folder, `hydradb-recall-${crypto.randomUUID()}.txt`);
    const inline = buildHydraContextBlock({ ...recall, hostLimit, restPath });
    if (inline === block) continue;
    try {
      if (folder === own) {
        if (!await privateDirectory(dataDir) || !await privateDirectory(own, true)) continue;
        await fs.writeFile(path.join(own, ".gitignore"), "*\n", { flag: "wx" }).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      }
      await fs.writeFile(restPath, whole, { flag: "wx", mode: 0o600 });
    } catch {
      continue;
    }
    if (folder === own) {
      const entries = await fs.readdir(own, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !/^hydradb-recall-[0-9a-f-]{36}\.txt$/.test(entry.name)) continue;
        const file = path.join(own, entry.name);
        const stats = await fs.stat(file).catch(() => null);
        if (stats && Date.now() - stats.mtimeMs > REST_FILE_TTL_MS) await fs.rm(file, { force: true }).catch(() => {});
      }
    }
    return inline;
  }
  return block;
}

/**
 * Throw when an ingest reported items the server did not accept so the caller retries.
 * @param result object - { acceptedIds, failedIds } from a client ingest call
 * @param label string - short description used in the thrown message
 */
function assertIngestAccepted(result, label) {
  // An item the starter credit could not pay for fails with the server's own
  // text. It is a plan refusal (never retried), but for this item only.
  const refused = result && Array.isArray(result.refused) ? result.refused : [];
  if (refused.length) {
    throw new HydraBillingError({ code: "PLAN_LIMITED", message: refused[0].message, resetsAt: null, perItem: true });
  }
  const failedIds = result && Array.isArray(result.failedIds) ? result.failedIds : [];
  if (failedIds.length) {
    throw new Error(`${label}: ${failedIds.length} item(s) not accepted`);
  }
}

// The async sync hooks report a sync that left files unstored on stderr with a
// non-zero exit, as they do when a request throws. Async hooks never block.
function assertSyncComplete(summary) {
  if (summary.errors.length) {
    throw new Error(`workspace sync incomplete: ${summary.errors.join(" | ")}`);
  }
}

async function autoCaptureTurn({ client, configResult, sessionId, userPrompt, assistantText, sourceId }) {
  const result = await client.addConversationMemory(userPrompt, assistantText, {
    userName: configResult.config.userName || undefined,
    customInstructions:
      configResult.config.memoryCustomInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId: sourceId || `claude-turn:${sessionId}:${Date.now()}`
  });
  assertIngestAccepted(result, "conversation capture");
}

async function autoUpsertSession({ client, configResult, sessionId, session }) {
  const transcript = renderSessionTranscript(sessionId, session, configResult.workspaceName);
  const transcriptHash = digest(transcript);
  if (session.lastSessionTranscriptHash === transcriptHash) {
    return false;
  }

  const result = await client.addTextMemory(transcript, {
    infer: true,
    isMarkdown: true,
    title: `Claude Code session ${sessionId}`,
    userName: configResult.config.userName || undefined,
    customInstructions:
      configResult.config.memoryCustomInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId: sessionMemorySourceId(sessionId)
  });
  assertIngestAccepted(result, "session upsert");

  session.lastSessionTranscriptHash = transcriptHash;
  session.lastSessionTranscriptUpdatedAt = new Date().toISOString();
  return true;
}

const MAX_PENDING_CAPTURES = 50;

/**
 * Append a turn to the session's retry queue, trimming the oldest past the cap.
 * @param session object - the per-session state record
 * @param capture object - the turn to retry later
 */
function queuePendingCapture(session, capture) {
  if (!Array.isArray(session.pendingCaptures)) {
    session.pendingCaptures = [];
  }
  if (session.pendingCapture) {
    session.pendingCaptures.unshift(session.pendingCapture);
    session.pendingCapture = null;
  }
  session.pendingCaptures.push(capture);
  if (session.pendingCaptures.length > MAX_PENDING_CAPTURES) {
    session.pendingCaptures = session.pendingCaptures.slice(-MAX_PENDING_CAPTURES);
  }
}

/**
 * Flush queued turn captures oldest first, keeping failures so a stuck turn never blocks newer replies.
 * @param client object - the Hydra client wrapper
 * @param configResult object - the resolved plugin configuration
 * @param session object - the per-session state record whose queue drains
 */
async function flushPendingCaptures({ client, configResult, session, reportRefusal = () => {} }) {
  if (!Array.isArray(session.pendingCaptures) || !session.pendingCaptures.length) {
    return;
  }
  const remaining = [];
  for (const pending of session.pendingCaptures) {
    try {
      await autoCaptureTurn({ client, configResult, ...pending });
      if (pending.captureHash) {
        session.lastCaptureHash = pending.captureHash;
        session.lastCaptureUpdatedAt = new Date().toISOString();
      }
    } catch (error) {
      // A turn refused for want of a plan is dropped: retrying it never helps.
      // The session keeps its turns locally either way.
      if (error instanceof HydraBillingError && error.resetsAt == null) {
        // A refused item is reported once, here, as it is dropped. A workspace
        // refusal was reported when it was recorded; a skipped call adds nothing.
        if (error.perItem) {
          reportRefusal(error);
        }
        continue;
      }
      // Keep the turn queued so a transient failure retries on a later stop; the
      // queue is bounded by MAX_PENDING_CAPTURES, which evicts the oldest turns.
      remaining.push(pending);
    }
  }
  session.pendingCaptures = remaining;
}

async function handleSessionStart() {
  const runtime = await getRuntime();
  const { configResult, dataDir } = runtime;
  const lines = ["<hydradb-status>"];

  if (!configResult.configured) {
    lines.push("HydraDB plugin is installed but not configured.");
    if (!configResult.config.apiKey) {
      lines.push(noApiKeyMessage());
    } else {
      lines.push(
        `Set HYDRADB_API_KEY and HYDRADB_DATABASE, or add one of ${PROJECT_CONFIG_FILES.join(
          ", "
        )} to the workspace.`
      );
    }
  } else {
    lines.push(`HydraDB is active for workspace "${configResult.workspaceName}".`);
    lines.push(`sub-tenant: ${configResult.config.subTenantId}`);
    lines.push(
      `auto-recall=${configResult.config.autoRecall} auto-ingest=${configResult.config.autoIngest}`
    );
    lines.push(
      `capture-mode=${configResult.config.captureMode} search-mode=${configResult.config.searchMode} ingestion-mode=${configResult.config.ingestionMode}`
    );
    lines.push("Relevant HydraDB context will be recalled automatically on each user prompt.");
  }

  if (configResult.errors.length) {
    lines.push(`config-notes: ${configResult.errors.join(" | ")}`);
  }

  lines.push("</hydradb-status>");
  const additionalContext = lines.join("\n");
  await appendDebugLog(dataDir, configResult.config.debug, "session-start", {
    configured: configResult.configured,
    emitted: true,
    errorCount: configResult.errors.length
  });
  emitHookContext("SessionStart", additionalContext);
}

// One workspace sync from the state the previous sync recorded. Call it only while holding the
// workspace-sync lock: overlapping syncs (session start, file edits, a manual ingest) could
// otherwise upload an older version of a file last, or delete chunks another sync just uploaded.
async function syncFromState(runtime, options = {}) {
  const state = await readState(runtime.dataDir);
  let summary;
  try {
    summary = await syncWorkspace({
      client: runtime.client,
      config: runtime.configResult.config,
      projectRoot: runtime.configResult.projectRoot,
      workspaceName: runtime.configResult.workspaceName,
      state,
      ...options
    });
  } catch (error) {
    // A billing refusal stopped the sync after the state recorded what earlier
    // batches got back; keep that, so those files are not sent again.
    if (error instanceof HydraBillingError) {
      await writeState(runtime.dataDir, state);
    }
    throw error;
  }
  await writeState(runtime.dataDir, state, { removedFilePaths: removedPaths(summary) });
  return summary;
}

// Sync the files of this project edited while another sync held its lock. The lock holder does
// this before it lets go, so an edit is never left out. Paths go back on the queue when their
// sync fails, or when the batch limit defers them; deferred paths are synced in the next batch.
async function syncPendingEdits(runtime, summary) {
  const { dataDir, configResult } = runtime;
  for (;;) {
    const queued = await takePendingSyncPaths(dataDir, configResult.projectRoot);
    if (!queued.length) {
      return summary;
    }
    // A file deleted or renamed since it was queued has nothing to upload; the next full sync
    // reconciles it. Keeping it would fail every later drain.
    const paths = (await Promise.all(queued.map(async (file) => ((await pathExists(file)) ? file : null)))).filter(Boolean);
    if (!paths.length) {
      continue;
    }
    let edits;
    try {
      edits = await syncFromState(runtime, { candidatePaths: paths });
    } catch (error) {
      await addPendingSyncPaths(dataDir, configResult.projectRoot, paths);
      throw error;
    }
    summary.errors.push(...edits.errors);
    if (edits.errors.length) {
      // Keep them for the next sync rather than retrying in a loop against a failing API.
      await addPendingSyncPaths(dataDir, configResult.projectRoot, paths);
      return summary;
    }
    const deferred = edits.skippedFiles
      .filter((entry) => entry.reason === "deferred")
      .map((entry) => path.join(configResult.projectRoot, entry.path));
    if (deferred.length) {
      await addPendingSyncPaths(dataDir, configResult.projectRoot, deferred);
    }
  }
}

async function syncWorkspaceLocked(runtime, options = {}, lockOptions = {}) {
  return withWorkspaceSyncLock(
    runtime.dataDir,
    async () => syncPendingEdits(runtime, await syncFromState(runtime, options)),
    lockOptions
  );
}

// A hook does not wait long behind another sync: the holder takes queued edits before it lets go.
const HOOK_SYNC_WAIT_MS = 2000;

// A refused write was reported once when it was refused; a sync hook does not
// repeat it for every file it could not store.
function assertSyncCompleteUnlessRefused(client, summary) {
  if (!client.billingBlock("write")) {
    assertSyncComplete(summary);
  }
}

async function handleSessionSyncHook() {
  const runtime = await getRuntime({ background: true });
  const { client, configResult } = runtime;

  if (!client || !configResult.config.autoIngest || client.billingBlock("write")) {
    return;
  }

  try {
    assertSyncCompleteUnlessRefused(client, await syncWorkspaceLocked(runtime, {}, { waitMs: HOOK_SYNC_WAIT_MS }));
  } catch (error) {
    // Another sync is running; the next session start syncs the workspace again.
    // A billing refusal was reported once when it was refused.
    if (!(error instanceof LockBusyError || error instanceof HydraBillingError)) throw error;
  }
}

async function handleUserPromptSubmit() {
  const input = await readStdinJson();
  const runtime = await getRuntime({ background: true });
  const { client, configResult, state, dataDir } = runtime;
  const session = currentSessionState(state, input.session_id || "unknown");
  const rawPrompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const prompt = redactSecrets(rawPrompt).trim();
  const now = new Date().toISOString();
  const isSlashCommand = rawPrompt.startsWith("/");
  const hasIgnoreMarker = Boolean(
    configResult.config.ignoreMarker && rawPrompt.includes(configResult.config.ignoreMarker)
  );
  const skipCapture = !rawPrompt || isSlashCommand || hasIgnoreMarker || !prompt;
  const skipReason = !rawPrompt
    ? "empty-prompt"
    : isSlashCommand
      ? "slash-command"
      : hasIgnoreMarker
        ? "ignore-marker"
        : !prompt
          ? "empty-after-redaction"
          : "";

  session.pendingPrompt = skipCapture ? "" : prompt;
  session.pendingPromptUpdatedAt = now;
  session.updatedAt = now;
  selectSession(state, input.session_id || "unknown");
  await writeState(dataDir, state);

  if (isSlashCommand) {
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: skipReason,
      preservedLastRecall: Boolean(state.lastRecall)
    });
    return;
  }

  if (!client || !configResult.config.autoRecall) {
    state.lastRecall = {
      sessionId: input.session_id || "unknown",
      query: prompt || rawPrompt,
      searchMode: configResult.config.searchMode,
      skipped: true,
      reason: client ? "auto-recall-disabled" : "not-configured",
      updatedAt: now
    };
    await writeState(dataDir, state);
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: client ? "auto-recall-disabled" : "not-configured"
    });
    return;
  }

  if (!rawPrompt || !prompt) {
    state.lastRecall = {
      sessionId: input.session_id || "unknown",
      query: prompt || rawPrompt,
      searchMode: configResult.config.searchMode,
      skipped: true,
      reason: skipReason,
      updatedAt: now
    };
    await writeState(dataDir, state);
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: skipReason
    });
    return;
  }

  const recall = await performRecall(client, configResult.config, prompt);

  const additionalContext = await recallBlock(
    {
      query: prompt,
      memory: recall.memory,
      knowledge: recall.knowledge,
      errors: recall.errors,
      maxContextChars: configResult.config.maxContextChars
    },
    { hostLimit: HOST.hookLimit, dataDir, transcriptPath: input.transcript_path, sessionId: input.session_id }
  );

  state.lastRecall = {
    sessionId: input.session_id || "unknown",
    query: prompt,
    searchMode: recall.searchMode,
    skipped: false,
    emitted: Boolean(additionalContext),
    memoryCount: recall.memory.chunks.length,
    knowledgeCount: recall.knowledge.chunks.length,
    memoryGraphPathCount:
      recall.memory.graphContext?.queryPathsDetailed?.length || recall.memory.queryPaths.length,
    knowledgeGraphPathCount:
      recall.knowledge.graphContext?.queryPathsDetailed?.length || recall.knowledge.queryPaths.length,
    errors: recall.errors,
    additionalContext,
    updatedAt: now
  };
  if (configResult.config.debug) {
    state.lastRecall.memory = recall.memory;
    state.lastRecall.knowledge = recall.knowledge;
  }
  await writeState(dataDir, state);
  await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
    sessionId: input.session_id || "unknown",
    query: prompt,
    emitted: Boolean(additionalContext),
    memoryCount: recall.memory.chunks.length,
    knowledgeCount: recall.knowledge.chunks.length,
    errorCount: recall.errors.length
  });

  if (additionalContext) {
    emitHookContext("UserPromptSubmit", additionalContext);
  }
}

async function handleStop() {
  const input = await readStdinJson();
  const runtime = await getRuntime({ background: true });
  const { client, configResult, state, dataDir } = runtime;

  if (input.stop_hook_active) {
    return;
  }

  const sessionId = input.session_id || "unknown";
  const session = currentSessionState(state, sessionId);
  const userPrompt = typeof session.pendingPrompt === "string" ? session.pendingPrompt.trim() : "";
  const rawAssistantText = extractVisibleText(input.last_assistant_message);
  const assistantText = redactSecrets(rawAssistantText).trim();
  const now = new Date().toISOString();
  // The marker is looked for in the reply before redaction: redaction can remove it (for example
  // from `API_TOKEN=hydra-ignore-...`), and the turn must still be skipped.
  const hasIgnoreMarker = Boolean(
    configResult.config.ignoreMarker &&
      (userPrompt.includes(configResult.config.ignoreMarker) ||
        rawAssistantText.includes(configResult.config.ignoreMarker))
  );

  session.pendingPrompt = "";
  session.pendingPromptUpdatedAt = now;
  session.updatedAt = now;
  selectSession(state, sessionId);

  if (!userPrompt || !assistantText) {
    await writeState(dataDir, state);
    return;
  }

  const combined = `${userPrompt}\n---\n${assistantText}`;
  const captureHash = digest(combined);
  if (hasIgnoreMarker) {
    await writeState(dataDir, state);
    return;
  }

  appendTurn(session, {
    user: userPrompt,
    assistant: assistantText,
    savedAt: now
  });

  // Persist the completed exchange before ingest so a failed API call leaves
  // the reply on disk for retry, not only in memory.
  await writeState(dataDir, state);

  const shouldSkipTurnCapture = userPrompt.length < 24 && assistantText.length < 24;
  if (!client || configResult.config.captureMode === "off") {
    return;
  }

  const capturesTurn =
    configResult.config.captureMode === "turn" || configResult.config.captureMode === "both";

  if (capturesTurn && !shouldSkipTurnCapture && session.lastCaptureHash !== captureHash) {
    queuePendingCapture(session, {
      sessionId,
      sourceId: `claude-turn:${sessionId}:${Date.now()}`,
      userPrompt,
      assistantText,
      captureHash
    });
    // Persist the queued turn before any network call so a stop timeout or a
    // killed hook still retries it on the next stop.
    await writeState(dataDir, state);
  }

  try {
    if (capturesTurn) {
      await flushPendingCaptures({ client, configResult, session, reportRefusal: runtime.reportRefusal });
    }

    if (
      configResult.config.captureMode === "session-upsert" ||
      configResult.config.captureMode === "both"
    ) {
      await autoUpsertSession({ client, configResult, sessionId, session });
    }
  } catch (error) {
    // keep the remaining pending captures so the next stop retries them. A
    // session save refused item by item is reported once; the next stop saves
    // a longer transcript, which is a new item.
    if (error instanceof HydraBillingError && error.perItem) {
      runtime.reportRefusal(error);
    }
  }

  await writeState(dataDir, state);
}

async function handlePostToolUse() {
  const input = await readStdinJson();
  const runtime = await getRuntime({ background: true });
  const { client, configResult } = runtime;

  if (!client || !configResult.config.autoIngest) {
    return;
  }

  const paths = extractPathsFromToolInput(input.tool_input, input.cwd || runtime.cwd);
  if (!paths.length) {
    return;
  }

  // Queue the edit first. If another sync holds the lock, it syncs the queued edit before it
  // lets go; otherwise this hook syncs it.
  await addPendingSyncPaths(runtime.dataDir, configResult.projectRoot, paths);
  // While writes are refused the edit stays queued for the first sync after.
  if (client.billingBlock("write")) {
    return;
  }
  try {
    const summary = await withWorkspaceSyncLock(
      runtime.dataDir,
      async () => syncPendingEdits(runtime, { errors: [] }),
      { waitMs: HOOK_SYNC_WAIT_MS }
    );
    assertSyncCompleteUnlessRefused(client, summary);
  } catch (error) {
    if (!(error instanceof LockBusyError || error instanceof HydraBillingError)) throw error;
  }
}

function usage() {
  process.stderr.write(
    [
      "Usage:",
      "  node scripts/plugin.mjs session-start",
      "  node scripts/plugin.mjs session-sync-hook",
      "  node scripts/plugin.mjs user-prompt-submit",
      "  node scripts/plugin.mjs post-tool-use",
      "  node scripts/plugin.mjs stop",
      "  node scripts/plugin.mjs query [--json] <query>",
      "  node scripts/plugin.mjs ingest [--json] [--force]            (sync workspace)",
      "  node scripts/plugin.mjs ingest --note [--json] <text>        (store a memory)",
      "  node scripts/plugin.mjs ingest --session [--json] [id]       (upsert session)",
      "  node scripts/plugin.mjs doctor [--json]",
      "  node scripts/plugin.mjs last-recall [--json]",
      "",
      "  Deprecated aliases (still work, one warning): search|recall -> query,",
      "  status -> doctor, remember|save-session|sync-workspace|reindex -> ingest"
    ].join("\n")
  );
}

function formatStatusText(summary) {
  return [
    `configured: ${summary.configured}`,
    `workspace: ${summary.workspaceName}`,
    `projectRoot: ${summary.projectRoot}`,
    `dataDir: ${summary.dataDir}`,
    `configSources: ${summary.configSources.length ? summary.configSources.join(", ") : "(none)"}`,
    `dataConfigPath: ${summary.dataConfigPath}`,
    `apiBaseUrl: ${summary.resolvedConfig.apiBaseUrl}`,
    `tenantId: ${summary.resolvedConfig.tenantId || "(missing)"}`,
    `subTenantId: ${summary.resolvedConfig.subTenantId}`,
    `autoRecall: ${summary.resolvedConfig.autoRecall}`,
    `autoIngest: ${summary.resolvedConfig.autoIngest}`,
    `captureMode: ${summary.resolvedConfig.captureMode}`,
    `searchMode: ${summary.resolvedConfig.searchMode}`,
    `ingestionMode: ${summary.resolvedConfig.ingestionMode}`,
    `recallMode: ${summary.resolvedConfig.recallMode}`,
    `graphContext: ${summary.resolvedConfig.graphContext}`,
    `maxContextChars: ${summary.resolvedConfig.maxContextChars ?? "not set"}`,
    `requestTimeoutMs: ${summary.resolvedConfig.requestTimeoutMs}`,
    `writeTimeoutMs: ${summary.resolvedConfig.writeTimeoutMs}`,
    `maxMemoryCharsPerChunk: ${summary.resolvedConfig.maxMemoryCharsPerChunk}`,
    `maxMemoryChunksPerFile: ${summary.resolvedConfig.maxMemoryChunksPerFile}`,
    `ignoreMarker: ${summary.resolvedConfig.ignoreMarker}`,
    `trackedFiles: ${summary.stateSummary.trackedFiles}`,
    `trackedSessions: ${summary.stateSummary.trackedSessions}`,
    summary.errors.length ? `errors: ${summary.errors.join(" | ")}` : "errors: none"
  ].join("\n");
}

// With no API key, say how to get one; a key without a database keeps the short message.
function notConfiguredError(runtime) {
  return new Error(
    runtime.configResult.config.apiKey
      ? "HydraDB is not configured"
      : `HydraDB is not configured.\n${noApiKeyMessage()}`
  );
}

async function handleStatus(args) {
  const runtime = await getRuntime();
  const summary = formatStatus(runtime.configResult, runtime.state);
  const nextSteps = runtime.configResult.config.apiKey ? "" : noApiKeyMessage();
  if (args.includes("--json")) {
    emitJson(nextSteps ? { ...summary, nextSteps } : summary);
    return;
  }
  process.stdout.write(`${formatStatusText(summary)}\n${nextSteps ? `${nextSteps}\n` : ""}`);
}

function formatLastRecallText(lastRecall) {
  const lines = [
    `sessionId: ${lastRecall.sessionId || "unknown"}`,
    `updatedAt: ${lastRecall.updatedAt || "(unknown)"}`,
    `searchMode: ${lastRecall.searchMode || "(unknown)"}`,
    `skipped: ${Boolean(lastRecall.skipped)}`
  ];

  if (lastRecall.skipped) {
    lines.push(`reason: ${lastRecall.reason || "unknown"}`);
    return lines.join("\n");
  }

  lines.push(`emitted: ${Boolean(lastRecall.emitted)}`);
  lines.push(`memoryCount: ${lastRecall.memoryCount ?? 0}`);
  lines.push(`knowledgeCount: ${lastRecall.knowledgeCount ?? 0}`);
  lines.push(
    `memoryGraphPathCount: ${lastRecall.memoryGraphPathCount ?? 0}`
  );
  lines.push(
    `knowledgeGraphPathCount: ${lastRecall.knowledgeGraphPathCount ?? 0}`
  );
  lines.push(lastRecall.errors?.length ? `errors: ${lastRecall.errors.join(" | ")}` : "errors: none");
  return lines.join("\n");
}

async function handleLastRecall(args) {
  const jsonMode = args.includes("--json");
  const runtime = await getRuntime();
  const lastRecall = runtime.state.lastRecall;

  if (!lastRecall) {
    throw new Error("no auto-recall payload has been recorded yet");
  }

  if (jsonMode) {
    emitJson(lastRecall);
    return;
  }

  process.stdout.write(`${formatLastRecallText(lastRecall)}\n`);
}

async function handleRemember(args) {
  const jsonMode = args.includes("--json");
  const text = args.filter((arg) => arg !== "--json").join(" ").trim();
  if (!text) {
    throw new Error("remember requires text");
  }

  const runtime = await getRuntime();
  if (!runtime.client) {
    throw notConfiguredError(runtime);
  }

  const sanitizedText = redactSecrets(text).trim();
  if (!sanitizedText) {
    throw new Error("remember content was empty after redaction");
  }

  const sourceId = `manual-memory:${Date.now()}`;
  const remembered = await runtime.client.addTextMemory(sanitizedText, {
    infer: true,
    isMarkdown: /[#*_`>-]/.test(sanitizedText),
    title: "Claude Code manual memory",
    userName: runtime.configResult.config.userName || undefined,
    customInstructions:
      runtime.configResult.config.memoryCustomInstructions ||
      DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId
  });
  assertIngestAccepted(remembered, "remember");

  if (jsonMode) {
    emitJson({ sourceId, redacted: wasRedacted(text, sanitizedText) });
    return;
  }

  process.stdout.write(
    wasRedacted(text, sanitizedText)
      ? "Stored memory in HydraDB after redacting sensitive tokens.\n"
      : "Stored memory in HydraDB.\n"
  );
}

async function handleSaveSession(args) {
  const jsonMode = args.includes("--json");
  const runtime = await getRuntime();
  if (!runtime.client) {
    throw notConfiguredError(runtime);
  }

  const sessionId = resolveSessionId(args.filter((arg) => arg !== "--json"), runtime.state);
  if (!sessionId) {
    throw new Error("save-session requires a known session id");
  }

  const session = runtime.state.sessions[sessionId];
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  if (!turns.length) {
    throw new Error(`no stored turns found for session ${sessionId}`);
  }

  const transcript = renderSessionTranscript(
    sessionId,
    session,
    runtime.configResult.workspaceName
  );

  const saved = await runtime.client.addTextMemory(transcript, {
    infer: true,
    isMarkdown: true,
    title: `Claude Code session ${sessionId}`,
    userName: runtime.configResult.config.userName || undefined,
    customInstructions:
      runtime.configResult.config.memoryCustomInstructions ||
      DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId: sessionMemorySourceId(sessionId)
  });
  assertIngestAccepted(saved, "save-session");

  const payload = {
    sessionId,
    turnCount: turns.length,
    sourceId: sessionMemorySourceId(sessionId)
  };

  if (jsonMode) {
    emitJson(payload);
    return;
  }

  process.stdout.write(
    `Stored session ${sessionId} in HydraDB as one upserted memory with ${turns.length} turns.\n`
  );
}

function renderRecallText(result) {
  const lines = [];

  if (result.searchMode === "memory" || result.searchMode === "both") {
    lines.push("Memories:");
    if (result.memory.chunks.length) {
      for (const chunk of result.memory.chunks) {
        lines.push(`- ${chunk.title || "Memory"}: ${chunk.text}`);
      }
    } else {
      lines.push("- none");
    }
  }

  if (result.searchMode === "both") {
    lines.push("");
  }

  if (result.searchMode === "knowledge" || result.searchMode === "both") {
    lines.push("Knowledge:");
    if (result.knowledge.chunks.length) {
      for (const chunk of result.knowledge.chunks) {
        lines.push(`- ${chunk.title || "Knowledge"}: ${chunk.text}`);
      }
    } else {
      lines.push("- none");
    }
  }

  if (result.errors.length) {
    lines.push("");
    lines.push(`errors: ${result.errors.join(" | ")}`);
  }
  for (const [label, response] of [["memory", result.memory], ["knowledge", result.knowledge]]) {
    if (response.warnings?.length) lines.push(`${label} warnings: ${JSON.stringify(response.warnings)}`);
  }

  return lines.join("\n");
}

async function handleRecall(args, commandName = "recall") {
  const jsonMode = args.includes("--json");
  const rawQuery = args.filter((arg) => arg !== "--json").join(" ").trim();
  const query = redactSecrets(rawQuery).trim();
  if (!query) {
    throw new Error(`${commandName} requires a query`);
  }

  const runtime = await getRuntime();
  if (!runtime.client) {
    throw notConfiguredError(runtime);
  }

  const { billingError, allFailed, ...recall } = await performRecall(runtime.client, runtime.configResult.config, query);
  // Nothing came back because of a billing refusal: fail with its message alone.
  if (billingError && allFailed) {
    throw billingError;
  }
  const payload = { query, ...recall };
  const isServerText = usesServerPrompt(recall.memory) || usesServerPrompt(recall.knowledge);

  if (jsonMode) {
    // The block without a limit, for scripts. It has llm_prompt, so the results do not repeat it.
    emitJson({
      ...(isServerText ? { additionalContext: buildHydraContextBlock(payload) } : {}),
      query,
      ...recall,
      memory: { ...recall.memory, llmPrompt: undefined },
      knowledge: { ...recall.knowledge, llmPrompt: undefined }
    });
    return;
  }

  const text = isServerText ? await recallBlock(payload, { hostLimit: HOST.commandLimit, dataDir: runtime.dataDir }) : renderRecallText(payload);
  process.stdout.write(`${text}\n`);
}

async function handleSyncWorkspace(args) {
  const jsonMode = args.includes("--json");
  const force = args.includes("--force");
  const runtime = await getRuntime();

  if (!runtime.client) {
    throw notConfiguredError(runtime);
  }

  const summary = await syncWorkspaceLocked(runtime, { force });
  // A refused write stops the sync; say why once rather than once per file.
  const refused = runtime.client.refusedInThisRun("write");
  if (refused) {
    throw new HydraBillingError(refused);
  }

  if (jsonMode) {
    emitJson(summary);
    return;
  }

  process.stdout.write(
    [
      `scanned: ${summary.scanned}`,
      `synced: ${summary.synced}`,
      `skipped: ${summary.skipped}`,
      `memory: ${summary.syncedAs.memory}`,
      `knowledge: ${summary.syncedAs.knowledge}`,
      summary.errors.length ? `errors: ${summary.errors.join(" | ")}` : "errors: none"
    ].join("\n") + "\n"
  );
}

async function handleSearch(args) {
  await handleRecall(args, "search");
}

// Canonical write umbrella (CONTRACT §3): `ingest` covers the three prior write
// actions. `--note <text>` stores a memory (was `remember`); `--session [id]`
// upserts the session (was `save-session`); with neither it syncs the workspace
// (was `sync-workspace`/`reindex`). This lets the plugin's own skills call the
// canonical command directly instead of the deprecated names.
async function handleIngest(args) {
  if (args.includes("--session")) {
    await handleSaveSession(args.filter((arg) => arg !== "--session"));
    return;
  }
  const noteIndex = args.indexOf("--note");
  if (noteIndex !== -1) {
    await handleRemember([...args.slice(0, noteIndex), ...args.slice(noteIndex + 1)]);
    return;
  }
  await handleSyncWorkspace(args);
}

// User-facing command names aligned to the shared contract (CONTRACT §3). Every
// prior name keeps working as a deprecated alias that emits exactly one stderr
// warning naming its canonical replacement. The warning goes to stderr so it
// never corrupts the `--json` stdout that marketplace skill files parse.
const DEPRECATED_COMMANDS = {
  search: "query",
  recall: "query",
  status: "doctor",
  remember: "ingest",
  "save-session": "ingest",
  "sync-workspace": "ingest",
  reindex: "ingest"
};

function warnDeprecatedCommand(name) {
  process.stderr.write(
    `[hydradb] "${name}" is deprecated; use "${DEPRECATED_COMMANDS[name]}" instead.\n`
  );
}

async function main() {
  const [, , command, ...args] = process.argv;

  if (command && Object.prototype.hasOwnProperty.call(DEPRECATED_COMMANDS, command)) {
    warnDeprecatedCommand(command);
  }

  switch (command) {
    case "session-start":
      await handleSessionStart();
      return;
    case "session-sync-hook":
      await handleSessionSyncHook();
      return;
    case "user-prompt-submit":
      await handleUserPromptSubmit();
      return;
    case "post-tool-use":
      await handlePostToolUse();
      return;
    case "stop":
      await handleStop();
      return;
    // Canonical user-facing commands.
    case "query":
      await handleRecall(args, "query");
      return;
    case "ingest":
      await handleIngest(args);
      return;
    case "doctor":
      await handleStatus(args);
      return;
    case "last-recall":
      await handleLastRecall(args);
      return;
    // Deprecated aliases — still fully functional (warned above).
    case "status":
      await handleStatus(args);
      return;
    case "remember":
      await handleRemember(args);
      return;
    case "save-session":
      await handleSaveSession(args);
      return;
    case "search":
      await handleSearch(args);
      return;
    case "recall":
      await handleRecall(args, "recall");
      return;
    case "sync-workspace":
    case "reindex":
      await handleSyncWorkspace(args);
      return;
    default:
      usage();
      process.exitCode = 1;
  }
}

// Exit once the command is done and its output is written. Waiting for the event loop to empty
// is not enough: the vendored SDK clears its request timer only when fetch resolves, so a refused
// or unresolvable connection left the timer armed and every hook alive for the full request
// timeout.
function exitWhenFlushed() {
  const flushed = [process.stdout, process.stderr].map(
    (stream) => new Promise((resolve) => stream.write("", () => resolve()))
  );
  Promise.all(flushed).then(() => process.exit());
}

main()
  .catch((error) => {
    process.stderr.write(`${redactSecrets(error.message)}\n`);
    process.exitCode = 1;
  })
  .finally(() => Promise.allSettled(pendingWrites).then(exitWhenFlushed));
