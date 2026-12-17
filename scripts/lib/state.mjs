import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_STATE = {
  version: 1,
  files: {},
  sessions: {},
  lastSessionId: "",
  lastRecall: null
};

function cloneDefaultState() {
  return JSON.parse(JSON.stringify(DEFAULT_STATE));
}

function toEpoch(value) {
  if (typeof value !== "string" || !value) {
    return -Infinity;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

function chooseVersionedField(previous, next, field, timestampField) {
  const previousTime = toEpoch(previous?.[timestampField]);
  const nextTime = toEpoch(next?.[timestampField]);

  if (nextTime > previousTime) {
    return {
      value: next?.[field],
      timestamp: next?.[timestampField]
    };
  }

  if (previousTime > nextTime) {
    return {
      value: previous?.[field],
      timestamp: previous?.[timestampField]
    };
  }

  if (next?.[field] !== undefined) {
    return {
      value: next[field],
      timestamp: next?.[timestampField]
    };
  }

  return {
    value: previous?.[field],
    timestamp: previous?.[timestampField]
  };
}

function mergeSession(previous, next) {
  const merged = {
    ...previous,
    ...next
  };

  const pendingPrompt = chooseVersionedField(previous, next, "pendingPrompt", "pendingPromptUpdatedAt");
  if (pendingPrompt.value !== undefined || pendingPrompt.timestamp) {
    merged.pendingPrompt = pendingPrompt.value ?? "";
    merged.pendingPromptUpdatedAt = pendingPrompt.timestamp || "";
  }

  const turns = chooseVersionedField(previous, next, "turns", "turnsUpdatedAt");
  if (Array.isArray(turns.value)) {
    merged.turns = turns.value;
    merged.turnsUpdatedAt = turns.timestamp || "";
  }

  const lastCapture = chooseVersionedField(
    previous,
    next,
    "lastCaptureHash",
    "lastCaptureUpdatedAt"
  );
  if (lastCapture.value !== undefined || lastCapture.timestamp) {
    merged.lastCaptureHash = lastCapture.value ?? "";
    merged.lastCaptureUpdatedAt = lastCapture.timestamp || "";
  }

  const lastTranscript = chooseVersionedField(
    previous,
    next,
    "lastSessionTranscriptHash",
    "lastSessionTranscriptUpdatedAt"
  );
  if (lastTranscript.value !== undefined || lastTranscript.timestamp) {
    merged.lastSessionTranscriptHash = lastTranscript.value ?? "";
    merged.lastSessionTranscriptUpdatedAt = lastTranscript.timestamp || "";
  }

  const updatedAt = toEpoch(next?.updatedAt) > toEpoch(previous?.updatedAt)
    ? next?.updatedAt
    : previous?.updatedAt || next?.updatedAt || "";
  if (updatedAt) {
    merged.updatedAt = updatedAt;
  }

  return merged;
}

export async function ensureDataDir(dataDir) {
  await fs.mkdir(dataDir, { recursive: true });
}

// What each state object held when readState returned it. writeState sends only the sessions,
// files and fields its writer changed since then; everything else keeps the value on disk, so a
// hook that loaded the state earlier cannot put back an older copy of another session's turns,
// retry queue or file digest.
const loadedSnapshots = new WeakMap();

function snapshotOf(state) {
  const entries = (value) => new Map(Object.entries(value || {}).map(([key, entry]) => [key, JSON.stringify(entry)]));
  const { sessions, files, ...fields } = state;
  return { sessions: entries(sessions), files: entries(files), fields: entries(fields) };
}

// State objects whose writer chose the current session (a prompt or a stop). Only these set
// lastSessionId; a writer that merely read it (a workspace sync) keeps the value on disk.
const sessionChosen = new WeakSet();

/** Make `sessionId` the session that `ingest --session` saves when it is given no id. */
export function selectSession(state, sessionId) {
  state.lastSessionId = sessionId;
  sessionChosen.add(state);
}

export async function readState(dataDir) {
  const state = await readStateFile(dataDir);
  loadedSnapshots.set(state, snapshotOf(state));
  return state;
}

async function readStateFile(dataDir) {
  await ensureDataDir(dataDir);
  const statePath = path.join(dataDir, "state.json");

  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...cloneDefaultState(),
      ...parsed,
      files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
      lastSessionId: typeof parsed.lastSessionId === "string" ? parsed.lastSessionId : "",
      lastRecall: parsed.lastRecall && typeof parsed.lastRecall === "object" ? parsed.lastRecall : null
    };
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return cloneDefaultState();
    }
    return cloneDefaultState();
  }
}

// `removedFilePaths` carries the tracked files this write intends to FORGET.
// The `files` merge below re-reads what is on disk so a concurrent single-file
// sync does not lose its addition, but a spread can only add or overwrite keys —
// never drop one. Without an explicit removal list, a file deleted from the
// in-memory state is resurrected from `current` on every write, so a deleted
// source stays tracked forever and every full sync re-attempts its delete.
export async function writeState(dataDir, state, { removedFilePaths = [] } = {}) {
  await ensureDataDir(dataDir);
  const statePath = path.join(dataDir, "state.json");
  await withLock(`${statePath}.lock`, STATE_LOCK, () => mergeAndWrite(dataDir, statePath, state, removedFilePaths));
}

/**
 * Change state.json in place under its lock: `mutate` gets what is on disk now,
 * so a change to one field cannot put back another writer's older copy of it.
 * @param dataDir string - the plugin data folder
 * @param mutate function - (current) => void, edits current in place
 */
export async function updateState(dataDir, mutate) {
  await ensureDataDir(dataDir);
  const statePath = path.join(dataDir, "state.json");
  await withLock(`${statePath}.lock`, STATE_LOCK, async () => {
    const current = await readStateFile(dataDir);
    mutate(current);
    await writeAtomically(statePath, `${JSON.stringify(current, null, 2)}\n`);
  });
}

// A lock's owner refreshes its file time every third of `staleMs` while it works, so a lock is
// stale only when its owner stopped (died or hung), however long the work takes. A waiter waits
// longer than `staleMs`, so it takes over a dead owner's lock before it gives up.
// state.json: a write takes milliseconds.
const STATE_LOCK = { staleMs: 10000, waitMs: 15000, what: "state.json" };
// Workspace sync: one sync uploads, deletes and records its files at a time.
const SYNC_LOCK = { staleMs: 30000, waitMs: 35000, what: "workspace sync" };

export class LockBusyError extends Error {}

/**
 * Run `work` while this process holds the workspace-sync lock of `dataDir`. Two syncs that
 * overlap (a session-start sync and a file-edit sync, two edits of one file, or two projects
 * that share the data folder and its state.json) could otherwise upload an older version last,
 * delete chunks the other one just uploaded, or lose each other's rollback records. Callers read
 * state.json inside `work`, so they start from what the previous sync recorded.
 * @param {{ waitMs?: number }} [options] how long to wait for another sync; throws LockBusyError after
 */
export async function withWorkspaceSyncLock(dataDir, work, { waitMs = SYNC_LOCK.waitMs } = {}) {
  await ensureDataDir(dataDir);
  return withLock(path.join(dataDir, "workspace-sync.lock"), { ...SYNC_LOCK, waitMs }, work);
}

// Files edited while a sync runs wait here, per project. The sync that holds the lock takes its
// own project's edits before it lets go of it; another project's edits stay queued for that
// project's next hook or session start. An edit hook so never waits behind a long sync, and its
// file is not dropped.
const PENDING_SYNC = "pending-sync.json";

/** Queue `paths` of `projectRoot` for its next workspace sync. */
export async function addPendingSyncPaths(dataDir, projectRoot, paths) {
  await updatePending(dataDir, (queues) => {
    const key = path.resolve(projectRoot);
    queues[key] = [...new Set([...(queues[key] || []), ...paths])];
  });
}

/** Take (and clear) the queued paths of `projectRoot`; other projects' paths stay queued. */
export async function takePendingSyncPaths(dataDir, projectRoot) {
  let taken = [];
  await updatePending(dataDir, (queues) => {
    const key = path.resolve(projectRoot);
    taken = queues[key] || [];
    delete queues[key];
  });
  return taken;
}

async function updatePending(dataDir, change) {
  await ensureDataDir(dataDir);
  const file = path.join(dataDir, PENDING_SYNC);
  await withLock(`${file}.lock`, { ...STATE_LOCK, what: PENDING_SYNC }, async () => {
    const queues = await readPending(file);
    change(queues);
    if (Object.keys(queues).length) {
      await writeAtomically(file, JSON.stringify(queues));
    } else {
      await fs.rm(file, { force: true });
    }
  });
}

async function readPending(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    const queues = {};
    for (const [root, paths] of Object.entries(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {})) {
      if (Array.isArray(paths)) queues[root] = paths.filter((entry) => typeof entry === "string");
    }
    return queues;
  } catch {
    return {};
  }
}

async function writeAtomically(file, text) {
  const tempPath = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, text, "utf8");
  await fs.rename(tempPath, file);
}

// Parallel sessions (two terminals, a hook and a command) write state.json at the same time.
// writeState reads the file, merges, and renames a new file over it; without a lock, a writer
// that read before another writer's rename replaces that write, and its turns are lost. A lock is
// a file created with O_EXCL that holds its owner's pid and a random token, so it works between
// processes and only its owner removes it.
async function withLock(lockPath, { staleMs, waitMs, what }, work) {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + waitMs;
  let locked = false;
  for (;;) {
    try {
      await fs.writeFile(lockPath, token, { flag: "wx" });
      locked = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        break; // the folder does not allow a lock file at all; run as before
      }
    }
    const removed = await removeAbandonedLock(lockPath, staleMs);
    if (Date.now() > deadline) {
      throw new LockBusyError(`${what} is locked by another HydraDB process (${lockPath}); this update was not saved`);
    }
    if (!removed) {
      await sleep(5 + Math.floor(Math.random() * 20));
    }
  }
  // Keep the lock fresh while the work runs.
  const lease = locked
    ? setInterval(() => {
        readLock(lockPath)
          .then((owner) => (owner === token ? fs.utimes(lockPath, new Date(), new Date()) : undefined))
          .catch(() => {});
      }, Math.max(1000, Math.floor(staleMs / 3)))
    : null;
  lease?.unref();
  try {
    return await work();
  } finally {
    if (lease) clearInterval(lease);
    if (locked) {
      await removeIfOwned(lockPath, token);
    }
  }
}

// The lock's text, MISSING when there is no lock file, or UNREADABLE.
const MISSING = Symbol("missing");
const UNREADABLE = Symbol("unreadable");

async function readLock(lockPath) {
  try {
    return await fs.readFile(lockPath, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? MISSING : UNREADABLE;
  }
}

async function removeIfOwned(lockPath, token) {
  if ((await readLock(lockPath)) === token) {
    await fs.rm(lockPath, { force: true });
  }
}

function ownerIsGone(owner) {
  if (typeof owner !== "string") {
    return false;
  }
  const pid = Number.parseInt(owner.split(":")[0], 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

// Remove the lock when its owner process is gone or it is older than `staleMs` (an unreadable
// lock is judged by age only). Only one waiter does this at a time (it holds `<lock>.takeover`),
// and it removes the lock only if it still finds the same lock it judged, so it never removes a
// lock another waiter just took. Returns true when the lock is gone.
async function removeAbandonedLock(lockPath, staleMs) {
  const owner = await readLock(lockPath);
  if (owner === MISSING) {
    return true; // released meanwhile
  }
  const stat = await fs.stat(lockPath).catch(() => null);
  if (!stat) {
    return true;
  }
  const stale = Date.now() - stat.mtimeMs > staleMs;
  if (!stale && !ownerIsGone(owner)) {
    return false;
  }
  const takeoverPath = `${lockPath}.takeover`;
  try {
    await fs.writeFile(takeoverPath, String(process.pid), { flag: "wx" });
  } catch {
    // Another waiter is taking it over. A takeover file is left only by a waiter that died.
    const takeover = await fs.stat(takeoverPath).catch(() => null);
    if (takeover && Date.now() - takeover.mtimeMs > STATE_LOCK.staleMs) {
      await fs.rm(takeoverPath, { force: true });
    }
    return false;
  }
  try {
    const again = await fs.stat(lockPath).catch(() => null);
    const same = again && again.mtimeMs === stat.mtimeMs && (await readLock(lockPath)) === owner;
    if (same) {
      await fs.rm(lockPath, { force: true });
    }
  } finally {
    await fs.rm(takeoverPath, { force: true });
  }
  return true;
}

async function mergeAndWrite(dataDir, statePath, state, removedFilePaths) {
  const current = await readStateFile(dataDir);
  // A state object that did not come from readState counts as changed everywhere.
  const loaded = loadedSnapshots.get(state);
  const changed = (kind, key, value) => !loaded || loaded[kind].get(key) !== JSON.stringify(value);

  const sessions = { ...(current.sessions || {}) };
  for (const [sessionId, next] of Object.entries(state.sessions || {})) {
    if (changed("sessions", sessionId, next)) {
      sessions[sessionId] = mergeSession(sessions[sessionId] || {}, next);
    }
  }

  // An entry this writer did not change keeps the disk value, also when it is gone from disk:
  // a full sync that removed a file's record must not get it back from an older reader.
  const files = { ...(current.files || {}) };
  for (const [filePath, entry] of Object.entries(state.files || {})) {
    if (changed("files", filePath, entry)) {
      files[filePath] = entry;
    }
  }
  for (const filePath of removedFilePaths) {
    delete files[filePath];
  }

  const next = { ...cloneDefaultState(), ...current };
  const { sessions: _sessions, files: _files, ...fields } = state;
  for (const [key, value] of Object.entries(fields)) {
    if (changed("fields", key, value)) {
      next[key] = value;
    }
  }
  next.files = files;
  next.sessions = sessions;
  // The session a prompt or a stop chose; a writer that did not choose one keeps the disk value.
  if (sessionChosen.has(state)) {
    next.lastSessionId = state.lastSessionId || "";
  }
  next.lastSessionId = next.lastSessionId || "";

  const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, statePath);
  // What this writer just saved is its new baseline.
  loadedSnapshots.set(state, snapshotOf(state));
}
