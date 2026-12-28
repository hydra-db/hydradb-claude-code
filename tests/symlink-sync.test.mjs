import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

// A file edited through a symlinked workspace is tracked under the link path. A full sync must
// keep that file and must not delete the shared source (review of #32).
test("an edit through a symlinked root followed by a full sync deletes nothing", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-sync-"));
  const real = path.join(base, "real");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "notes.md"), "# Notes\n\nfirst text\n");
  const link = path.join(base, "link");
  fs.symlinkSync(real, link, "junction");

  const realFile = path.join(real, "notes.md");
  const linkFile = path.join(link, "notes.md");
  const deleted = [];
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.source_id).filter(Boolean), failedIds: [] }),
    uploadKnowledge: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.id).filter(Boolean), failedIds: [] }),
    deleteKnowledge: async (ids) => {
      deleted.push(...ids);
      return { deletedIds: ids };
    },
    deleteMemories: async (ids) => {
      deleted.push(...ids);
      return { deletedIds: ids };
    }
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 25, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  // Tracked by an earlier hook run under the link path, with the digest of the old text.
  const state = {
    files: { [linkFile]: { digest: "stale", relPath: "notes.md", target: "memory", chunkCount: 1, syncedAt: "2026-11-01T00:00:00.000Z" } },
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };

  // The edit arrives under the link path. The hook syncs that path only.
  fs.writeFileSync(realFile, "# Notes\n\nsecond text\n");
  const hookSummary = await syncWorkspace({ client, config, projectRoot: real, workspaceName: "w", state, candidatePaths: [linkFile] });
  assert.equal(hookSummary.deleted, 0, JSON.stringify(hookSummary.deletedFiles));

  // A full sync scans the real root. It must not treat the file as deleted.
  const fullSummary = await syncWorkspace({ client, config, projectRoot: real, workspaceName: "w", state });
  assert.deepEqual(fullSummary.deletedFiles, [], JSON.stringify(fullSummary.deletedFiles));
  assert.deepEqual(deleted, [], `deleted ids: ${JSON.stringify(deleted)}`);
  assert.equal(fs.existsSync(realFile), true);
  const canonical = await fs.promises.realpath(realFile);
  assert.ok(Object.keys(state.files).includes(canonical), `keys: ${JSON.stringify(Object.keys(state.files))}`);
  assert.ok(!Object.keys(state.files).includes(linkFile), "link-path key should be migrated away");
});

// A tracked file replaced by a symlink to another tracked file. The two records track different
// relPaths, so they must not merge: the old content of a.md must still be deleted (review of #32).
test("a file replaced by a symlink to another tracked file still has its old content deleted", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-collide-")));
  const aFile = path.join(real, "a.md");
  const bFile = path.join(real, "b.md");
  fs.writeFileSync(aFile, "# A\n\nold a text\n");
  fs.writeFileSync(bFile, "# B\n\nb text\n");
  const deletedIds = [];
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.source_id).filter(Boolean), failedIds: [] }),
    uploadKnowledge: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.id).filter(Boolean), failedIds: [] }),
    deleteKnowledge: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; },
    deleteMemories: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; }
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 25, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  const recordFor = (relPath) => ({ digest: "d-" + relPath, relPath, target: "memory", chunkCount: 1, syncedAt: "2026-11-01T00:00:00.000Z" });
  // Stale record: a.md was tracked through a folder alias, and that alias path now resolves to b.md.
  // The file-symlink form needs privileges that Windows may deny, so the alias is a folder junction.
  const alias = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-alias-"));
  fs.rmdirSync(alias);
  fs.symlinkSync(real, alias, "junction");
  const aliasB = path.join(alias, "b.md");
  const state = { files: { [aliasB]: recordFor("a.md"), [bFile]: recordFor("b.md") }, sessions: {}, lastSessionId: "", lastRecall: null };
  // a.md is gone from disk: the stale record must delete its old content.
  fs.unlinkSync(aFile);

  const summary = await syncWorkspace({ client, config, projectRoot: real, workspaceName: "w", state });
  assert.ok(
    summary.deletedFiles.some((entry) => entry.path === "a.md"),
    `deletedFiles: ${JSON.stringify(summary.deletedFiles)}`
  );
  const canonicalB = await fs.promises.realpath(bFile);
  assert.ok(Object.keys(state.files).includes(canonicalB), `keys: ${JSON.stringify(Object.keys(state.files))}`);
});

// A live a.md, still on disk, with a stale alias record for the same relPath. The alias must not
// delete the source id that the live a.md owns (review of #32).
test("a stale alias record does not delete the source of a live file with the same relPath", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-live-")));
  const aFile = path.join(real, "a.md");
  const bFile = path.join(real, "b.md");
  fs.writeFileSync(aFile, "# A\n\nlive a text\n");
  fs.writeFileSync(bFile, "# B\n\nb text\n");
  const deletedIds = [];
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.source_id).filter(Boolean), failedIds: [] }),
    uploadKnowledge: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.id).filter(Boolean), failedIds: [] }),
    deleteKnowledge: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; },
    deleteMemories: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; }
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 25, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  const recordFor = (relPath) => ({ digest: "stale-" + relPath, relPath, target: "memory", chunkCount: 1, syncedAt: "2026-11-01T00:00:00.000Z" });
  // Stale alias folder: its b.md path resolves to b.md, but the record carries a.md's relPath.
  const alias = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-live-alias-"));
  fs.rmdirSync(alias);
  fs.symlinkSync(real, alias, "junction");
  const state = { files: { [path.join(alias, "b.md")]: recordFor("a.md"), [bFile]: recordFor("b.md") }, sessions: {}, lastSessionId: "", lastRecall: null };

  const summary = await syncWorkspace({ client, config, projectRoot: real, workspaceName: "w", state });
  assert.ok(
    !summary.deletedFiles.some((entry) => entry.path === "a.md"),
    `a.md was deleted while live: ${JSON.stringify(summary.deletedFiles)}`
  );
  assert.ok(
    summary.syncedFiles.some((entry) => entry.path === "a.md"),
    `a.md was not uploaded: ${JSON.stringify(summary.syncedFiles)}`
  );
});

// A stale two-chunk alias record and a live a.md that now fits in one chunk. The live file owns
// only its current id; the stale record's old chunk ids must be deleted (review of #32).
test("a stale alias record deletes old chunk ids the live file no longer owns", async () => {
  const { syncWorkspace } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/workspace-sync.mjs")).href);
  const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-shrink-")));
  const aFile = path.join(real, "a.md");
  const bFile = path.join(real, "b.md");
  fs.writeFileSync(aFile, "# A\n\nshort live a text\n");
  fs.writeFileSync(bFile, "# B\n\nb text\n");
  const uploaded = [];
  const deletedIds = [];
  const client = {
    tenantId: "db",
    subTenantId: "",
    addMemories: async (batch) => {
      const ids = (batch || []).map((item) => item.source_id).filter(Boolean);
      uploaded.push(...ids);
      return { acceptedIds: ids, failedIds: [] };
    },
    uploadKnowledge: async (batch) => ({ acceptedIds: (batch || []).map((item) => item.id).filter(Boolean), failedIds: [] }),
    deleteKnowledge: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; },
    deleteMemories: async (ids) => { deletedIds.push(...ids); return { deletedIds: ids, failedIds: [] }; }
  };
  const config = {
    includeGlobs: ["**/*.md"], excludeGlobs: [], maxFileSizeBytes: 1e6, maxFilesPerSync: 25, maxMemoryCharsPerChunk: 1e6,
    maxMemoryChunksPerFile: 1, ingestionMode: "memory", writeTimeoutMs: 15000, userName: "", workspaceMemoryCustomInstructions: ""
  };
  const alias = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-symlink-shrink-alias-"));
  fs.rmdirSync(alias);
  fs.symlinkSync(real, alias, "junction");
  const state = {
    files: {
      [path.join(alias, "b.md")]: { digest: "stale", relPath: "a.md", target: "memory", chunkCount: 2, syncedAt: "2026-11-01T00:00:00.000Z" },
      [bFile]: { digest: "stale-b", relPath: "b.md", target: "memory", chunkCount: 1, syncedAt: "2026-11-01T00:00:00.000Z" }
    },
    sessions: {},
    lastSessionId: "",
    lastRecall: null
  };

  await syncWorkspace({ client, config, projectRoot: real, workspaceName: "w", state });
  const liveId = uploaded.find((id) => !id.includes(":chunk:") && deletedIds.indexOf(id) === -1);
  assert.equal(deletedIds.length, 2, `deleted: ${JSON.stringify(deletedIds)}`);
  assert.ok(deletedIds.every((id) => id.includes(":chunk:")), `deleted: ${JSON.stringify(deletedIds)}`);
  assert.ok(uploaded.length > 0 && !uploaded.some((id) => deletedIds.includes(id)), `uploaded ${JSON.stringify(uploaded)} deleted ${JSON.stringify(deletedIds)}`);
  assert.ok(liveId, "live a.md id survives");
});
