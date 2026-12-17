import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_WORKSPACE_MEMORY_INSTRUCTIONS
} from "./hydra-client.mjs";
import { redactSecrets } from "./sanitize.mjs";

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "target",
  "vendor"
]);

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function globToRegExp(glob) {
  const escaped = toPosix(glob)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "§§DOUBLE_STAR_DIR§§")
    .replace(/\*\*/g, "§§DOUBLE_STAR§§")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".");

  return new RegExp(
    `^${escaped
      .replace(/§§DOUBLE_STAR_DIR§§/g, "(?:.*/)?")
      .replace(/§§DOUBLE_STAR§§/g, ".*")}$`
  );
}

function matchAny(relPath, patterns) {
  return patterns.some((pattern) => globToRegExp(toPosix(pattern)).test(relPath));
}

function likelySensitive(relPath) {
  const lowered = relPath.toLowerCase();
  return (
    lowered.includes("/secrets/") ||
    lowered.includes("/private/") ||
    lowered.endsWith(".pem") ||
    lowered.endsWith(".key") ||
    lowered.endsWith(".crt") ||
    lowered.endsWith(".cer") ||
    lowered.endsWith(".p12") ||
    lowered.endsWith(".pfx") ||
    lowered.includes(".env")
  );
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 2048));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) {
      return true;
    }
    if (byte < 9 || (byte > 13 && byte < 32)) {
      suspicious += 1;
    }
  }
  return suspicious > sample.length * 0.15;
}

async function walk(rootDir, collector, prefix = "") {
  const entries = await fs.readdir(path.join(rootDir, prefix), { withFileTypes: true });

  for (const entry of entries) {
    const relPath = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      await walk(rootDir, collector, relPath);
      continue;
    }
    if (entry.isFile()) {
      collector.push(relPath);
    }
  }
}

function fileSourceId(projectRoot, relPath) {
  return `claude-file:${crypto
    .createHash("sha1")
    .update(`${projectRoot}:${relPath}`)
    .digest("hex")}`;
}

function normalizeText(value) {
  return value.replace(/\r\n/g, "\n").trim();
}

function isMarkdownPath(relPath) {
  return [".md", ".mdx"].includes(path.extname(relPath).toLowerCase());
}

function splitIntoChunks(text, maxChars) {
  if (!text) {
    return [];
  }

  if (text.length <= maxChars) {
    return [text];
  }

  const blocks = text.split(/\n{2,}/g);
  const chunks = [];
  let current = "";

  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    if (current) {
      chunks.push(current.trim());
      current = "";
    }

    if (block.length <= maxChars) {
      current = block;
      continue;
    }

    for (let offset = 0; offset < block.length; offset += maxChars) {
      const slice = block.slice(offset, offset + maxChars).trim();
      if (slice) {
        chunks.push(slice);
      }
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

function chooseIngestionTarget(config, chunkCount) {
  if (config.ingestionMode === "memory") {
    return "memory";
  }

  if (config.ingestionMode === "knowledge") {
    return "knowledge";
  }

  return chunkCount <= config.maxMemoryChunksPerFile ? "memory" : "knowledge";
}

function buildMemoryItems(file, projectRoot, config) {
  const chunks = splitIntoChunks(file.content, config.maxMemoryCharsPerChunk);
  const baseSourceId = fileSourceId(projectRoot, file.relPath);
  const customInstructions =
    config.workspaceMemoryCustomInstructions || DEFAULT_WORKSPACE_MEMORY_INSTRUCTIONS;

  return chunks.map((chunk, index) => ({
    text: chunk,
    infer: true,
    is_markdown: file.isMarkdown,
    title:
      chunks.length === 1
        ? file.relPath
        : `${file.relPath} (part ${index + 1}/${chunks.length})`,
    user_name: config.userName || undefined,
    custom_instructions: customInstructions,
    source_id:
      chunks.length === 1 ? baseSourceId : `${baseSourceId}:chunk:${index + 1}`
  }));
}

function memorySourceIds(projectRoot, relPath, chunkCount) {
  const baseSourceId = fileSourceId(projectRoot, relPath);
  if (chunkCount <= 1) {
    return [baseSourceId];
  }

  return Array.from({ length: chunkCount }, (_, index) => `${baseSourceId}:chunk:${index + 1}`);
}

function estimateMemoryItemBytes(item) {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
}

function batchMemoryItems(items, maxRequestBytes) {
  if (!items.length) {
    return [];
  }

  const batches = [];
  let current = [];
  let currentBytes = 256;

  for (const item of items) {
    const itemBytes = estimateMemoryItemBytes(item) + 2;
    const batchLimit = Math.max(maxRequestBytes, itemBytes + 1024);

    if (!current.length) {
      current = [item];
      currentBytes = 256 + itemBytes;
      continue;
    }

    if (currentBytes + itemBytes > batchLimit) {
      batches.push(current);
      current = [item];
      currentBytes = 256 + itemBytes;
      continue;
    }

    current.push(item);
    currentBytes += itemBytes;
  }

  if (current.length) {
    batches.push(current);
  }

  return batches;
}

function buildKnowledgeItem(file, projectRoot, workspaceName) {
  return {
    id: fileSourceId(projectRoot, file.relPath),
    tenant_id: file.tenantId,
    sub_tenant_id: file.subTenantId,
    title: file.relPath,
    source: "claude-code-plugin",
    description: `Workspace context synced from ${workspaceName}`,
    url: `hydradb://workspace/${encodeURIComponent(workspaceName)}/${file.relPath}`,
    timestamp: new Date(file.stats.mtimeMs).toISOString(),
    content: {
      text: file.content
    },
    metadata: {
      workspace: workspaceName,
      relative_path: file.relPath,
      extension: path.extname(file.relPath) || "none"
    },
    additional_metadata: {
      size_bytes: file.stats.size,
      plugin: "hydradb"
    }
  };
}

export function extractPathsFromToolInput(toolInput, cwd) {
  if (!toolInput || typeof toolInput !== "object") {
    return [];
  }

  const candidates = [];
  for (const key of ["file_path", "path", "notebook_path", "target_file"]) {
    if (typeof toolInput[key] === "string" && toolInput[key]) {
      candidates.push(toolInput[key]);
    }
  }

  if (Array.isArray(toolInput.paths)) {
    candidates.push(...toolInput.paths.filter((entry) => typeof entry === "string"));
  }

  return [...new Set(candidates)]
    .map((entry) => (path.isAbsolute(entry) ? entry : path.join(cwd, entry)))
    .filter(Boolean);
}

// The key a file is tracked under: its real path. A symlinked path and its target then share one entry.
async function canonicalPath(filePath) {
  try {
    return await fs.realpath(filePath);
  } catch {
    // A file that is gone has no real path. Resolve its folder so a symlinked folder still matches.
    const dir = await fs.realpath(path.dirname(filePath)).catch(() => path.dirname(filePath));
    return path.join(dir, path.basename(filePath));
  }
}

async function candidateSummary(filePath, projectRoot, config) {
  const stats = await fs.stat(filePath);
  // Compare resolved paths. A project reached through a symlink (macOS /var -> /private/var)
  // reports the link path for an edit but the resolved path for the root (#29).
  const realFile = await fs.realpath(filePath);
  const realRoot = await fs.realpath(projectRoot);
  const relPath = toPosix(path.relative(realRoot, realFile));

  if (!relPath || relPath.startsWith("../")) {
    return { eligible: false, relPath, reason: "outside-project-root" };
  }

  if (stats.size > config.maxFileSizeBytes) {
    return { eligible: false, relPath, reason: "too-large" };
  }

  if (likelySensitive(relPath)) {
    return { eligible: false, relPath, reason: "sensitive-path" };
  }

  if (!matchAny(relPath, config.includeGlobs)) {
    return { eligible: false, relPath, reason: "not-included" };
  }

  if (matchAny(relPath, config.excludeGlobs)) {
    return { eligible: false, relPath, reason: "excluded" };
  }

  const buffer = await fs.readFile(filePath);
  if (looksBinary(buffer)) {
    return { eligible: false, relPath, reason: "binary" };
  }

  const content = normalizeText(buffer.toString("utf8"));
  if (!content) {
    return { eligible: false, relPath, reason: "empty" };
  }

  if (config.ignoreMarker && content.includes(config.ignoreMarker)) {
    return { eligible: false, relPath, reason: "ignore-marker" };
  }

  const redactedContent = redactSecrets(content).trim();
  if (!redactedContent) {
    return { eligible: false, relPath, reason: "empty-after-redaction" };
  }

  // A file that redaction changes is tracked by the digest of its uploaded text. When redaction
  // gets a new pattern, that text changes, so the file is uploaded again and the stored copy does
  // not keep a secret the older rules missed. A file with nothing to redact keeps the digest of
  // its content, so an upgrade does not upload every file again.
  const digested = redactedContent === content.trim() ? content : redactedContent;
  const digest = crypto.createHash("sha256").update(digested).digest("hex");
  return {
    eligible: true,
    filePath,
    relPath,
    content: redactedContent,
    digest,
    stats,
    isMarkdown: isMarkdownPath(relPath)
  };
}

async function gatherFiles(projectRoot) {
  const relPaths = [];
  await walk(projectRoot, relPaths);
  return relPaths.map((relPath) => path.join(projectRoot, relPath));
}

/**
 * Return the persisted rollback-delete queue, initializing missing buckets.
 * @param state object - the workspace sync state record
 * @return object - { memory: string[], knowledge: string[] }
 */
function pendingDeletesOf(state) {
  if (!state.pendingDeletes || typeof state.pendingDeletes !== "object") {
    state.pendingDeletes = { memory: [], knowledge: [] };
  }
  if (!Array.isArray(state.pendingDeletes.memory)) state.pendingDeletes.memory = [];
  if (!Array.isArray(state.pendingDeletes.knowledge)) state.pendingDeletes.knowledge = [];
  return state.pendingDeletes;
}

/**
 * Record source ids whose rollback delete did not confirm so a later sync retries them.
 * @param state object - the workspace sync state record
 * @param target string - "memory" or "knowledge"
 * @param ids string[] - source ids still stored remotely
 */
function queuePendingDeletes(state, target, ids) {
  if (!ids || !ids.length) return;
  const bucket = target === "memory" ? pendingDeletesOf(state).memory : pendingDeletesOf(state).knowledge;
  const seen = new Set(bucket);
  for (const id of ids) {
    if (id != null && !seen.has(id)) {
      seen.add(id);
      bucket.push(id);
    }
  }
}

/**
 * Collect the source ids of every currently tracked file, by target.
 * @param state object - the workspace sync state record
 * @param projectRoot string - absolute workspace root used to derive ids
 * @return object - { memory: Set, knowledge: Set } of live source ids
 */
function liveSourceIds(state, projectRoot) {
  const memory = new Set();
  const knowledge = new Set();
  for (const previous of Object.values(state.files || {})) {
    if (!previous || !previous.relPath) continue;
    if (previous.target === "memory") {
      for (const id of memorySourceIds(projectRoot, previous.relPath, previous.chunkCount || 1)) {
        memory.add(id);
      }
    } else if (previous.target === "knowledge") {
      knowledge.add(fileSourceId(projectRoot, previous.relPath));
    }
  }
  return { memory, knowledge };
}

/**
 * Retry queued rollback deletes, dropping ids a tracked file now owns and keeping any the server does not confirm gone.
 * @param client object - the Hydra client wrapper
 * @param config object - the resolved plugin configuration
 * @param state object - the workspace sync state record
 * @param summary object - the run summary that collects surfaced errors
 * @param live object - { memory: Set, knowledge: Set } of ids that must not be deleted
 */
async function drainPendingDeletes({ client, config, state, summary, live }) {
  const pending = pendingDeletesOf(state);
  const targets = [
    { key: "memory", liveSet: live.memory, remove: (ids, opts) => client.deleteMemories(ids, opts) },
    { key: "knowledge", liveSet: live.knowledge, remove: (ids, opts) => client.deleteKnowledge(ids, opts) }
  ];
  for (const target of targets) {
    // An id a tracked file now owns was re-created by a successful retry; drop it
    // without deleting so cleanup can never remove a live chunk. Delete only the
    // ids that stay orphaned.
    const queued = pending[target.key].filter((id) => !target.liveSet.has(id));
    if (!queued.length) {
      pending[target.key] = [];
      continue;
    }
    try {
      const result = await target.remove([...queued], { timeoutMs: config.writeTimeoutMs });
      const deleted = new Set(result?.deletedIds || []);
      pending[target.key] = queued.filter((id) => !deleted.has(id));
      if (pending[target.key].length) {
        summary.errors.push(`${target.key} rollback pending for ${pending[target.key].length} chunk(s); retained for retry`);
      }
    } catch (error) {
      pending[target.key] = queued;
      summary.errors.push(`${target.key} rollback retry failed: ${error.message}`);
    }
  }
}

export async function syncWorkspace({
  client,
  config,
  projectRoot,
  workspaceName,
  state,
  candidatePaths = null,
  force = false
}) {
  const filesToCheck = candidatePaths ?? (await gatherFiles(projectRoot));
  const summary = {
    scanned: 0,
    synced: 0,
    deleted: 0,
    skipped: 0,
    errors: [],
    syncedFiles: [],
    deletedFiles: [],
    skippedFiles: [],
    syncedAs: {
      memory: 0,
      knowledge: 0
    }
  };

  // Re-key tracked files by real path. Entries written before this change may use a symlink path;
  // a full sync would see that path as deleted and remove the shared source. A canonical entry wins.
  // Records merge only when they track the same relPath. A file replaced by a symlink to another
  // file keeps its own record under its old key, so the deletion pass still removes its content.
  const migratedFileKeys = [];
  const existingFiles = state.files || {};
  const rekeyed = {};
  const keptAliases = {};
  const aliases = [];
  for (const [key, entry] of Object.entries(existingFiles)) {
    const real = await canonicalPath(key);
    if (key === real) {
      rekeyed[real] = entry;
    } else {
      aliases.push({ key, real, entry });
    }
  }
  for (const { key, real, entry } of aliases) {
    const clash = rekeyed[real];
    if (!clash) {
      rekeyed[real] = entry;
      migratedFileKeys.push(key);
    } else if (clash.relPath === entry.relPath) {
      migratedFileKeys.push(key);
    } else {
      keptAliases[key] = entry;
    }
  }
  state.files = { ...rekeyed, ...keptAliases };
  summary.migratedFileKeys = migratedFileKeys;

  const staged = [];
  const scannedPaths = new Set();
  const liveRelPaths = new Set();
  const ineligibleByPath = new Map();
  const stagedByPath = new Map();

  for (const filePath of filesToCheck) {
    summary.scanned += 1;
    const key = await canonicalPath(filePath);
    scannedPaths.add(key);

    try {
      const details = await candidateSummary(filePath, projectRoot, config);
      if (!details.eligible) {
        summary.skipped += 1;
        if (details.relPath) {
          summary.skippedFiles.push({ path: details.relPath, reason: details.reason });
        }
        ineligibleByPath.set(key, details);
        continue;
      }

      liveRelPaths.add(details.relPath);
      const previous = state.files[key];
      if (!force && previous && previous.digest === details.digest) {
        summary.skipped += 1;
        summary.skippedFiles.push({ path: details.relPath, reason: "unchanged" });
        continue;
      }

      // A full batch defers the other changed files to the next sync. They were still checked
      // above, so the deletion pass below removes a file that is gone or no longer eligible and
      // keeps one that is only deferred.
      if (staged.length >= config.maxFilesPerSync) {
        summary.skipped += 1;
        summary.skippedFiles.push({ path: details.relPath, reason: "deferred" });
        continue;
      }

      const chunkCount = splitIntoChunks(details.content, config.maxMemoryCharsPerChunk).length;
      const target = chooseIngestionTarget(config, chunkCount);

      staged.push({
        ...details,
        filePath: key,
        chunkCount,
        target,
        tenantId: client.tenantId,
        subTenantId: client.subTenantId
      });
      stagedByPath.set(key, {
        relPath: details.relPath,
        target,
        chunkCount
      });
    } catch (error) {
      summary.errors.push(`${filePath}: ${error.message}`);
    }
  }

  const memoryFiles = staged.filter((file) => file.target === "memory");
  const knowledgeFiles = staged.filter((file) => file.target === "knowledge");

  const acceptedMemoryIds = new Set();
  const memoryItems = memoryFiles.flatMap((file) => buildMemoryItems(file, projectRoot, config));
  for (const batch of batchMemoryItems(memoryItems, config.maxFileSizeBytes)) {
    const { acceptedIds = [], failedIds = [] } =
      (await client.addMemories(batch, { upsert: true, timeoutMs: config.writeTimeoutMs })) || {};
    for (const id of acceptedIds) {
      acceptedMemoryIds.add(id);
    }
    for (const id of failedIds) {
      summary.errors.push(`memory ingest failed for ${id}; retained for retry`);
    }
  }

  const acceptedKnowledgeIds = new Set();
  for (let index = 0; index < knowledgeFiles.length; index += 5) {
    const batch = knowledgeFiles.slice(index, index + 5).map((file) =>
      buildKnowledgeItem(file, projectRoot, workspaceName)
    );
    const { acceptedIds = [], failedIds = [] } = (await client.uploadKnowledge(batch)) || {};
    for (const id of acceptedIds) {
      acceptedKnowledgeIds.add(id);
    }
    for (const id of failedIds) {
      summary.errors.push(`knowledge ingest failed for ${id}; retained for retry`);
    }
  }

  if (candidatePaths == null) {
    const memoryIdsToDelete = new Set();
    const knowledgeIdsToDelete = [];
    const deletedMemoryPaths = [];
    const deletedKnowledgePaths = [];

    // Source ids that live files own in this run: the new ids of staged files, and the recorded
    // ids of unchanged or deferred files. A stale record may delete only ids outside this set.
    const liveOwnedIds = { memory: new Set(), knowledge: new Set() };
    const addOwned = (target, relPath, chunkCount) => {
      if (target === "memory") {
        for (const id of memorySourceIds(projectRoot, relPath, chunkCount || 1)) {
          liveOwnedIds.memory.add(id);
        }
      } else if (target === "knowledge") {
        liveOwnedIds.knowledge.add(fileSourceId(projectRoot, relPath));
      }
    };
    for (const file of staged) {
      addOwned(file.target, file.relPath, file.chunkCount);
    }
    for (const key of scannedPaths) {
      if (stagedByPath.has(key) || ineligibleByPath.has(key)) continue;
      const record = state.files[key];
      if (record) addOwned(record.target, record.relPath, record.chunkCount);
    }

    for (const [filePath, previous] of Object.entries(state.files || {})) {
      const wasDeleted = !scannedPaths.has(filePath);
      const ineligible = ineligibleByPath.get(filePath);
      const stagedEntry = stagedByPath.get(filePath);

      // A live file still uses this relPath. Keep the ids it owns in this run, and delete the rest
      // of the stale record's ids (extra chunks after a shrink, or the other target after a
      // memory/knowledge switch). Deletion is confirmed per id below, so an unconfirmed id is
      // retried on the next sync.
      if (wasDeleted && previous?.relPath && liveRelPaths.has(previous.relPath)) {
        if (previous.target === "memory") {
          const staleIds = memorySourceIds(projectRoot, previous.relPath, previous.chunkCount || 1)
            .filter((id) => !liveOwnedIds.memory.has(id));
          if (!staleIds.length) {
            delete state.files[filePath];
            continue;
          }
          for (const id of staleIds) memoryIdsToDelete.add(id);
          deletedMemoryPaths.push({ filePath, relPath: previous.relPath, ids: staleIds, reason: "stale-alias" });
          continue;
        }
        if (previous.target === "knowledge") {
          const knowledgeId = fileSourceId(projectRoot, previous.relPath);
          if (liveOwnedIds.knowledge.has(knowledgeId)) {
            delete state.files[filePath];
            continue;
          }
          knowledgeIdsToDelete.push(knowledgeId);
          deletedKnowledgePaths.push({ filePath, relPath: previous.relPath, id: knowledgeId, reason: "stale-alias" });
          continue;
        }
        delete state.files[filePath];
        continue;
      }

      if (previous?.target === "memory") {
        const movedAwayFromMemory = stagedEntry && stagedEntry.target !== "memory";
        const isUnchangedMemory =
          !wasDeleted && !ineligible && (!stagedEntry || stagedEntry.target === "memory");
        if (isUnchangedMemory && !stagedEntry) {
          continue;
        }

        const currentMemoryIds =
          stagedEntry?.target === "memory"
            ? new Set(memorySourceIds(projectRoot, previous.relPath, stagedEntry.chunkCount))
            : new Set();
        const previousMemoryIds = memorySourceIds(
          projectRoot,
          previous.relPath,
          previous.chunkCount || 1
        );

        const shouldDeleteWholeMemory =
          wasDeleted || ineligible || movedAwayFromMemory;

        const staleMemoryIds = shouldDeleteWholeMemory
          ? previousMemoryIds
          : previousMemoryIds.filter((id) => !currentMemoryIds.has(id));

        for (const id of staleMemoryIds) {
          memoryIdsToDelete.add(id);
        }

        if (shouldDeleteWholeMemory && staleMemoryIds.length) {
          deletedMemoryPaths.push({
            filePath,
            relPath: previous.relPath,
            ids: staleMemoryIds,
            reason: wasDeleted
              ? "deleted"
              : movedAwayFromMemory
                ? "ingestion-target-changed"
                : ineligible.reason
          });
        }
      }

      if (previous?.target === "knowledge") {
        const movedAwayFromKnowledge = stagedEntry && stagedEntry.target !== "knowledge";

        if (!wasDeleted && !ineligible && !movedAwayFromKnowledge) {
          continue;
        }

        const knowledgeId = fileSourceId(projectRoot, previous.relPath);
        knowledgeIdsToDelete.push(knowledgeId);
        deletedKnowledgePaths.push({
          filePath,
          relPath: previous.relPath,
          id: knowledgeId,
          reason: wasDeleted
            ? "deleted"
            : movedAwayFromKnowledge
              ? "ingestion-target-changed"
              : ineligible.reason
        });
      }
    }

    // Reconcile deletions PER ID. The client returns which ids the server
    // confirmed deleted; drop tracked state ONLY for a file whose every id was
    // confirmed, and RETAIN (and surface) any file with an unconfirmed id so the
    // next sync retries it. A partial, no-op, or failed delete therefore never
    // drops tracking for context still stored remotely (the second silent bug).
    if (memoryIdsToDelete.size) {
      let deletedSet = new Set();
      try {
        const result = await client.deleteMemories([...memoryIdsToDelete], {
          timeoutMs: config.writeTimeoutMs
        });
        deletedSet = new Set(result?.deletedIds || []);
      } catch (error) {
        summary.errors.push(`memory delete failed: ${error.message}`);
      }

      for (const entry of deletedMemoryPaths) {
        const confirmed = entry.ids.length > 0 && entry.ids.every((id) => deletedSet.has(id));
        if (confirmed) {
          delete state.files[entry.filePath];
          summary.deleted += 1;
          summary.deletedFiles.push({ path: entry.relPath, filePath: entry.filePath, target: "memory", reason: entry.reason });
        } else {
          summary.errors.push(`memory delete incomplete for ${entry.relPath}; retained for retry`);
        }
      }
    }

    if (knowledgeIdsToDelete.length) {
      let deletedSet = new Set();
      try {
        const result = await client.deleteKnowledge(knowledgeIdsToDelete, {
          timeoutMs: config.writeTimeoutMs
        });
        deletedSet = new Set(result?.deletedIds || []);
      } catch (error) {
        summary.errors.push(`knowledge delete failed: ${error.message}`);
      }

      for (const entry of deletedKnowledgePaths) {
        if (deletedSet.has(entry.id)) {
          delete state.files[entry.filePath];
          summary.deleted += 1;
          summary.deletedFiles.push({ path: entry.relPath, filePath: entry.filePath, target: "knowledge", reason: entry.reason });
        } else {
          summary.errors.push(`knowledge delete incomplete for ${entry.relPath}; retained for retry`);
        }
      }
    }
  }

  const rollbackMemoryIds = [];
  const rollbackKnowledgeIds = [];
  for (const file of staged) {
    const ids =
      file.target === "memory"
        ? memorySourceIds(projectRoot, file.relPath, file.chunkCount)
        : [fileSourceId(projectRoot, file.relPath)];
    const acceptedSet = file.target === "memory" ? acceptedMemoryIds : acceptedKnowledgeIds;
    const acceptedHere = ids.filter((id) => acceptedSet.has(id));
    if (!ids.length || acceptedHere.length !== ids.length) {
      summary.errors.push(`${file.relPath}: ingest incomplete; retained for retry`);
      if (acceptedHere.length) {
        const sink = file.target === "memory" ? rollbackMemoryIds : rollbackKnowledgeIds;
        sink.push(...acceptedHere);
      }
      continue;
    }
    state.files[file.filePath] = {
      digest: file.digest,
      relPath: file.relPath,
      syncedAt: new Date().toISOString(),
      target: file.target,
      chunkCount: file.chunkCount
    };
    summary.synced += 1;
    summary.syncedFiles.push({ path: file.relPath, target: file.target });
    summary.syncedAs[file.target] += 1;
  }

  // Retry rollback deletes carried over from earlier runs now that tracking is
  // final, so an id a completed retry re-created is dropped instead of deleted.
  await drainPendingDeletes({
    client,
    config,
    state,
    summary,
    live: liveSourceIds(state, projectRoot)
  });

  // Roll back a partially accepted file so its stored chunks cannot outlive the
  // untracked file and leak on a later delete; the whole file retries next sync.
  // Any id the delete does not confirm gone is queued so the next sync retries
  // it, rather than orphaning a searchable chunk with no tracking.
  if (rollbackMemoryIds.length) {
    let deleted = new Set();
    try {
      const result = await client.deleteMemories(rollbackMemoryIds, { timeoutMs: config.writeTimeoutMs });
      deleted = new Set(result?.deletedIds || []);
    } catch (error) {
      summary.errors.push(`memory rollback failed: ${error.message}`);
    }
    queuePendingDeletes(state, "memory", rollbackMemoryIds.filter((id) => !deleted.has(id)));
  }
  if (rollbackKnowledgeIds.length) {
    let deleted = new Set();
    try {
      const result = await client.deleteKnowledge(rollbackKnowledgeIds, { timeoutMs: config.writeTimeoutMs });
      deleted = new Set(result?.deletedIds || []);
    } catch (error) {
      summary.errors.push(`knowledge rollback failed: ${error.message}`);
    }
    queuePendingDeletes(state, "knowledge", rollbackKnowledgeIds.filter((id) => !deleted.has(id)));
  }

  return summary;
}
