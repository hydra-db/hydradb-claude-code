// Live tier: every hook and command of the shipped plugin against a real HydraDB API.
// Skips unless HYDRADB_E2E=1. See e2e/README.md.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { createApi, throwawayDatabaseName } from "./lib/api.mjs";
import { expectCorrect } from "./lib/known.mjs";
import { createResults } from "./lib/results.mjs";
import { createSandbox, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook, writeTranscript } from "./lib/sandbox.mjs";
import { coverageGaps, registeredHooks } from "./lib/surface.mjs";
import { HOST as HOST_LIMITS } from "../scripts/lib/host.mjs";

const LIVE = process.env.HYDRADB_E2E === "1";
const BASE_URL = process.env.HYDRADB_E2E_BASE_URL;
const API_KEY = process.env.HYDRADB_E2E_API_KEY;
const GIVEN_DATABASE = process.env.HYDRADB_E2E_DATABASE || "";
const INDEX_BUDGET_MS = 10 * 60 * 1000;
const HOOKS = Object.fromEntries(registeredHooks().map((hook) => [hook.subcommand, hook]));
const VERSION = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8")).version;

// Surface keys no live scenario drives, with the reason. Empty: every key is covered.
const EXCLUDED = {};

const run = crypto.randomBytes(3).toString("hex");
const token = (name) => `${name}${run}`;
const TEXT = {
  note: `Release rule ${token("pay")}: the payments service deploys on Tuesdays after the 14:00 UTC freeze lifts, and the on-call engineer confirms the canary dashboard is green before promoting.`,
  remember: `Team convention ${token("std")}: standups moved to 10:15 local time and the notes live in the shared doc.`,
  noteJson: `Owner record ${token("own")}: Dana owns the rollback plan for the ledger migration.`,
  long: `Incident review ${token("inc")}: ` + Array.from({ length: 24 }, (_, i) => `step ${i + 1} of the ledger cutover was verified against the shadow database before traffic moved.`).join(" "),
  prompt: `What did we decide about the ${token("dep")} deploy window for the payments service?`,
  reply: `We agreed the ${token("dep")} deploy window is Tuesday afternoon, after the freeze lifts, with Dana on call.`,
  claude: `# Workspace ${token("ws")}\n\nUse pnpm for every package in this repository.\n`,
  guide: `# Guide ${token("gd")}\n\nThe release train leaves on Thursdays at 09:00 UTC. Hotfixes ride the next train.\n`,
  gone: `# Scratch ${token("gn")}\n\nTemporary notes that the next sync removes.\n`,
  added: `# Added ${token("nw")}\n\nWritten by a Write tool call and synced by the PostToolUse hook.\n`,
  memoryDoc: `# Memory doc ${token("md")}\n\nThe staging cluster restarts every Sunday at 02:00 UTC.\n`
};
const NOTE_TITLE = "Claude Code manual memory";
const SESSION_ID = `live-${run}`;

const api = LIVE && BASE_URL && API_KEY ? createApi({ baseUrl: BASE_URL, apiKey: API_KEY }) : null;
const results = createResults({ surface: "plugin", version: VERSION, baseUrl: BASE_URL || "", database: GIVEN_DATABASE });
const covered = new Set();
const seed = { runs: {}, ids: {}, sandboxes: {} };
let seedError = null;
let createdDatabase = "";

function scenario(id, { covers = [], finding } = {}, body) {
  covers.forEach((key) => covered.add(key));
  test(id, { skip: LIVE ? false : "HYDRADB_E2E is not 1" }, async (t) => {
    const started = Date.now();
    try {
      if (seedError) {
        throw new Error(`seeding failed: ${seedError.message}`);
      }
      const status = await expectCorrect(t, finding, () => body(t));
      results.record({ id, status, duration_ms: Date.now() - started, ...(finding ? { detail: finding } : {}) });
    } catch (error) {
      results.record({ id, status: "fail", duration_ms: Date.now() - started, detail: String(error.message).split("\n")[0].slice(0, 200) });
      throw error;
    }
  });
}

function skipScenario(id, detail) {
  test(id, { skip: detail }, () => {});
  if (LIVE) results.record({ id, status: "skip", detail });
}

function assertHookContract(subcommand, result) {
  const hook = HOOKS[subcommand];
  assert.ok(!result.timedOut && result.durationMs < hook.timeoutMs, `${subcommand} took ${result.durationMs}ms`);
  if (!hook.async) assert.equal(result.code, 0, `${subcommand} exited ${result.code}: ${result.stderr}`);
  assert.notEqual(result.code, 2);
  const output = parseStdoutJson(result.stdout);
  if (output?.hookSpecificOutput) assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
}

/** The host replaces a longer text by a preview, so the plugin must stay within its limits. */
function assertWithin(text, limits) {
  if (limits?.characters) assert.ok(text.length <= limits.characters, `${text.length} characters`);
  if (limits?.bytes) assert.ok(Buffer.byteLength(text) <= limits.bytes, `${Buffer.byteLength(text)} bytes`);
}

function assertNoKey(result) {
  assert.ok(!result.stdout.includes(API_KEY) && !result.stderr.includes(API_KEY), "the API key reached the output");
}

/**
 * The chunk recall returned for `id`, asserted to carry `text` whole. For a memory stored with
 * infer the server appends "\n\nExtra context: ..." after the stored text; that part is model
 * output and is not compared.
 */
function assertRecalledWhole(json, id, text) {
  assert.ok(id, "the source was never stored");
  const chunk = [...json.memory.chunks, ...json.knowledge.chunks].find((entry) => entry.sourceId === id);
  assert.ok(chunk, `recall did not return ${id}: ${describeChunks(json)}`);
  const rest = chunk.text.startsWith(text) ? chunk.text.slice(text.length) : null;
  if (rest === null || !(rest === "" || rest.startsWith("\n\nExtra context: "))) {
    let at = 0;
    while (chunk.text[at] === text[at]) at += 1;
    assert.fail(`recall changed ${id} at character ${at}: stored ${JSON.stringify(text.slice(at, at + 60))}, got ${JSON.stringify(chunk.text.slice(at, at + 60))} (${chunk.text.length} of ${text.length} characters)`);
  }
  return chunk;
}

function describeChunks(json) {
  return JSON.stringify([...json.memory.chunks, ...json.knowledge.chunks].map((chunk) => [chunk.sourceId, chunk.text.slice(0, 70)]));
}

async function poll(what, check, { timeoutMs = 90000, intervalMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function expectedTranscript(sandbox) {
  return [
    "# Claude Code session",
    "",
    `session_id: ${SESSION_ID}`,
    `workspace: ${sandbox.workspaceName}`,
    "turn_count: 1",
    "",
    "## Turn 1",
    "",
    "### User",
    TEXT.prompt,
    "",
    "### Assistant",
    TEXT.reply
  ].join("\n");
}

// ---- seed once through the plugin, then wait once ------------------------------------

async function seedEverything(database) {
  const settings = { HYDRADB_API_KEY: API_KEY, HYDRADB_DATABASE: database, HYDRADB_COLLECTION: "", HYDRADB_BASE_URL: BASE_URL };
  const notes = await createSandbox("notes", settings);
  const session = await createSandbox("session", { ...settings, HYDRADB_CAPTURE_MODE: "both" });
  const workspace = await createSandbox("knowledge", { ...settings, HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" });
  const memws = await createSandbox("memws", settings);
  Object.assign(seed.sandboxes, { notes, session, workspace, memws });
  const runs = seed.runs;

  runs.note = await notes.run(["ingest", "--note", TEXT.note]);
  runs.remember = await notes.run(["remember", TEXT.remember]);
  runs.noteJson = await notes.run(["ingest", "--note", "--json", TEXT.noteJson]);
  runs.long = await notes.run(["ingest", "--note", TEXT.long]);

  runs.sessionStart = await runHook(session, "session-start", hookInput.sessionStart(session, SESSION_ID));
  runs.promptBefore = await runHook(session, "user-prompt-submit", hookInput.userPromptSubmit(session, SESSION_ID, TEXT.prompt));
  await writeTranscript(session, SESSION_ID, [{ user: TEXT.prompt, assistant: TEXT.reply }]);
  runs.stop = await runHook(session, "stop", hookInput.stop(session, SESSION_ID, TEXT.reply));
  runs.stopState = await session.state();
  runs.saveSession = await session.run(["ingest", "--session", "--json", SESSION_ID]);
  runs.saveSessionAlias = await session.run(["save-session", "--json", SESSION_ID]);

  await workspace.writeFile("CLAUDE.md", TEXT.claude);
  await workspace.writeFile("docs/guide.md", TEXT.guide);
  await workspace.writeFile("notes/gone.md", TEXT.gone);
  runs.sessionSync = await runHook(workspace, "session-sync-hook", hookInput.sessionStart(workspace, `${SESSION_ID}-ws`));
  runs.sessionSyncState = await workspace.state();
  const addedPath = await workspace.writeFile("docs/new.md", TEXT.added);
  runs.postToolUse = await runHook(workspace, "post-tool-use", hookInput.postToolUse(workspace, `${SESSION_ID}-ws`, "Write", { file_path: addedPath, content: TEXT.added }));
  runs.postToolUseState = await workspace.state();
  runs.unchangedJson = await workspace.run(["ingest", "--json"]);
  runs.unchangedText = await workspace.run(["ingest"]);
  runs.force = await workspace.run(["ingest", "--json", "--force"]);

  await memws.writeFile("CLAUDE.md", TEXT.memoryDoc);
  runs.syncAlias = await memws.run(["sync-workspace", "--json"]);
  runs.reindexAlias = await memws.run(["reindex", "--json", "--force"]);

  const memoryTitles = [NOTE_TITLE, `Claude Code session ${SESSION_ID}`, "CLAUDE.md"];
  const knowledgeTitles = ["CLAUDE.md", "docs/guide.md", "notes/gone.md", "docs/new.md"];
  // A seed step the API refused leaves its source missing; the scenario that reads it fails
  // with that step's own error, so a short listing is not a seeding failure.
  const ids = seed.ids;
  await poll("seeded sources to be listed", async () => {
    const memories = await api.listSources(database, "memory");
    const knowledge = await api.listSources(database, "knowledge");
    ids.notes = memories.filter((item) => item.title === NOTE_TITLE).map((item) => item.memory_id);
    ids.session = memories.find((item) => item.memory_id === `claude-session:${SESSION_ID}:memory`)?.memory_id;
    ids.turn = memories.find((item) => item.memory_id?.startsWith(`claude-turn:${SESSION_ID}:`))?.memory_id;
    ids.memoryDoc = memories.find((item) => item.title === "CLAUDE.md")?.memory_id;
    ids.knowledge = Object.fromEntries(knowledge.filter((item) => knowledgeTitles.includes(item.title)).map((item) => [item.title, item.id]));
    const seenMemoryTitles = new Set(memories.map((item) => item.title));
    return ids.notes.length === 4 && ids.session && ids.turn && ids.memoryDoc && memoryTitles.every((title) => seenMemoryTitles.has(title)) && Object.keys(ids.knowledge).length === 4;
  }, { timeoutMs: 90000 }).catch((error) => {
    // No listing ever answered: report the API error, not a missing id list.
    if (!ids.notes) throw error;
  });

  const all = [...ids.notes, ids.session, ids.turn, ids.memoryDoc, ...Object.values(ids.knowledge)].filter(Boolean);
  ids.statuses = all.length === 0 ? {} : await poll("every seeded source to finish indexing", async () => {
    const statuses = await api.sourceStatuses(database, all);
    const terminal = all.every((id) => ["completed", "errored", "failed"].includes(statuses[id]?.indexing_status));
    return terminal ? statuses : null;
  }, { timeoutMs: INDEX_BUDGET_MS, intervalMs: 5000 });

  ids.noteByText = {};
  for (const id of ids.notes) {
    const inspected = await api.inspect(database, id);
    ids.noteByText[inspected.body?.data?.content] = id;
  }
}

before(async () => {
  if (!LIVE) return;
  for (const [name, value] of [["HYDRADB_E2E_BASE_URL", BASE_URL], ["HYDRADB_E2E_API_KEY", API_KEY]]) {
    if (!value) throw new Error(`HYDRADB_E2E=1 but ${name} is not set`);
  }
  let database = GIVEN_DATABASE;
  try {
    if (!database) {
      database = throwawayDatabaseName("plugin");
      await api.createDatabase(database);
      createdDatabase = database;
      await api.waitDatabaseReady(database);
    }
    results.database = database;
    seed.database = database;
    await seedEverything(database);
  } catch (error) {
    seedError = error;
  }
});

after(async () => {
  if (!LIVE) return;
  for (const sandbox of Object.values(seed.sandboxes)) await sandbox.cleanup();
  if (createdDatabase) {
    await api.deleteDatabase(createdDatabase).catch((error) => process.stderr.write(`could not delete ${createdDatabase}: ${error.message}\n`));
  }
  await results.write();
});

// ---- scenarios -----------------------------------------------------------------------

skipScenario("database.lifecycle", "the plugin has no database command; the harness creates and deletes the run's database over HTTP");

scenario("status.terminal", {}, () => {
  const expected = 4 + 3 + 4;
  assert.equal(Object.keys(seed.ids.statuses).length, expected, `only ${Object.keys(seed.ids.statuses).length} of ${expected} seeded sources were stored`);
  for (const [id, status] of Object.entries(seed.ids.statuses)) {
    assert.equal(status.indexing_status, "completed", `${id}: ${status.indexing_status} ${status.error_message}`);
  }
});

scenario("hook.session_start", { covers: ["hook:SessionStart:session-start"] }, () => {
  const result = seed.runs.sessionStart;
  assertHookContract("session-start", result);
  const context = parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, new RegExp(`HydraDB is active for workspace "${seed.sandboxes.session.workspaceName}"`));
  assert.match(context, /capture-mode=both/);
});

scenario("ingest.memory.text", { covers: ["cmd:ingest --note"] }, async () => {
  const result = seed.runs.note;
  assertNoKey(result);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Stored memory in HydraDB.\n");
  assert.ok(seed.ids.noteByText[TEXT.note], "the note is not stored with its exact text");
});

scenario("alias.remember", { covers: ["alias:remember"] }, () => {
  const result = seed.runs.remember;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /"remember" is deprecated; use "ingest"/);
  assert.ok(seed.ids.noteByText[TEXT.remember], "the remembered note is not stored with its exact text");
});

scenario("ingest.memory.note_json_flag", {}, () => {
  const stored = Object.keys(seed.ids.noteByText).find((text) => text.includes(token("own")));
  assert.equal(stored, TEXT.noteJson, "the stored note is not the text the user gave");
  assert.ok(parseStdoutJson(seed.runs.noteJson.stdout), "--json printed no JSON");
});

scenario("query.memory", { covers: ["cmd:query"] }, async () => {
  const { notes } = seed.sandboxes;
  const json = await notes.run(["query", "--json", `payments release rule ${token("pay")}`]);
  assertNoKey(json);
  assert.equal(json.code, 0, json.stderr);
  const payload = parseStdoutJson(json.stdout);
  assert.deepEqual(payload.errors, []);
  const chunk = assertRecalledWhole(payload, seed.ids.noteByText[TEXT.note], TEXT.note);
  assert.equal(chunk.title, NOTE_TITLE);

  const text = await notes.run(["query", `payments release rule ${token("pay")}`]);
  assertNoKey(text);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^<hydradb-context>\n/);
  const notesByTitle = text.stdout.split(/\n(?=### \d+\. )/)
    .filter((section) => /^### \d+\. (.+)\n/.exec(section)?.[1] === NOTE_TITLE);
  assert.ok(notesByTitle.length, `the CLI block has no result titled ${NOTE_TITLE}`);
  assert.ok(notesByTitle.some((section) => section.includes(`\n${TEXT.note}\n`)), "the CLI block does not carry the titled note whole");
});

for (const alias of ["search", "recall"]) {
  scenario(`alias.${alias}`, { covers: [`alias:${alias}`] }, async () => {
    const result = await seed.sandboxes.notes.run([alias, "--json", `standups convention ${token("std")}`]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, new RegExp(`"${alias}" is deprecated; use "query"`));
    const payload = parseStdoutJson(result.stdout);
    assertRecalledWhole(payload, seed.ids.noteByText[TEXT.remember], TEXT.remember);
  });
}

scenario("query.knowledge", {}, async () => {
  const result = await seed.sandboxes.workspace.run(["query", "--json", `release train Thursdays ${token("gd")}`]);
  assert.equal(result.code, 0, result.stderr);
  const payload = parseStdoutJson(result.stdout);
  assert.deepEqual(payload.errors, []);
  assert.equal(payload.searchMode, "knowledge");
  const chunk = payload.knowledge.chunks.find((entry) => entry.sourceId === seed.ids.knowledge["docs/guide.md"]);
  assert.ok(chunk, "knowledge recall did not return the synced guide");
  assert.equal(chunk.text, TEXT.guide.trim());
  assert.equal(chunk.title, "docs/guide.md");
});

scenario("query.both", {}, async () => {
  const result = await seed.sandboxes.workspace.run(["query", "--json", `payments release rule ${token("pay")} release train ${token("gd")}`], { env: { HYDRADB_SEARCH_MODE: "both" } });
  const payload = parseStdoutJson(result.stdout);
  assert.deepEqual(payload.errors, []);
  assertRecalledWhole(payload, seed.ids.noteByText[TEXT.note], TEXT.note);
  assert.ok(payload.knowledge.chunks.some((chunk) => chunk.text === TEXT.guide.trim()), "searchMode=both lost the knowledge side");
});

scenario("recall.inject", { covers: ["hook:UserPromptSubmit:user-prompt-submit"] }, async () => {
  const { notes } = seed.sandboxes;
  const result = await runHook(notes, "user-prompt-submit", hookInput.userPromptSubmit(notes, `${SESSION_ID}-r`, `When can the payments service deploy, per ${token("pay")}?`));
  assertHookContract("user-prompt-submit", result);
  assertNoKey(result);
  const context = parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /^<hydradb-context>/);
  assert.match(context, new RegExp(`^### \\d+\\. ${NOTE_TITLE}$`, "m"));
  assert.ok(context.includes(`\n${TEXT.note}\n`), "the injected context does not carry the stored note whole");
  assertWithin(context, HOST_LIMITS.hookLimit);
});

scenario("recall.inject.both", {}, async () => {
  const { workspace } = seed.sandboxes;
  const result = await runHook(workspace, "user-prompt-submit", hookInput.userPromptSubmit(workspace, `${SESSION_ID}-rb`, `payments release rule ${token("pay")} release train ${token("gd")}`), { env: { HYDRADB_SEARCH_MODE: "both" } });
  assertHookContract("user-prompt-submit", result);
  const context = parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext;
  const [memory, knowledge] = context.split("=== KNOWLEDGE CONTEXT ===");
  assert.ok(memory.includes(`\n${TEXT.note}\n`), "the injected context lost the stored note");
  assert.ok(knowledge?.includes(`\n${TEXT.guide.trim()}\n`), "the injected context does not carry the synced file's text");
  assert.doesNotMatch(context, /"(acl_revision_captured|tenant_metadata)"/);
});

scenario("last_recall.output", { covers: ["cmd:last-recall"] }, async () => {
  const { notes } = seed.sandboxes;
  const hook = await runHook(notes, "user-prompt-submit", hookInput.userPromptSubmit(notes, `${SESSION_ID}-l`, `Which convention covers ${token("std")}?`));
  const emitted = parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext;
  const json = parseStdoutJson((await notes.run(["last-recall", "--json"])).stdout);
  assert.equal(json.sessionId, `${SESSION_ID}-l`);
  assert.equal(json.emitted, true);
  assert.ok(json.memoryCount >= 1);
  assert.deepEqual(json.errors, []);
  assert.equal(json.additionalContext, emitted, "last-recall does not show what the hook injected");
  const text = (await notes.run(["last-recall"])).stdout;
  assert.match(text, /^emitted: true$/m);
  assert.match(text, /^errors: none$/m);
});

// Recall caps each chunk at 1200 characters. A cut chunk keeps a prefix of the stored text
// and ends with a marker that counts what was left out and names the source to fetch.
scenario("query.long_text", {}, async () => {
  const id = seed.ids.noteByText[TEXT.long];
  assert.ok(id, "the long note was never stored");
  const payload = parseStdoutJson((await seed.sandboxes.notes.run(["query", "--json", `ledger cutover incident review ${token("inc")}`])).stdout);
  const chunk = payload.memory.chunks.find((entry) => entry.sourceId === id);
  assert.ok(chunk, `recall did not return ${id}: ${describeChunks(payload)}`);
  const cut = /^([\s\S]*) \[truncated: (\d+) more characters; source (\S+)\]$/.exec(chunk.text);
  assert.ok(cut, `the cut chunk carries no truncation marker: ${JSON.stringify(chunk.text.slice(-120))}`);
  const [, kept, omitted, source] = cut;
  assert.ok(chunk.text.length <= 1200, `the chunk is ${chunk.text.length} characters`);
  assert.ok(TEXT.long.startsWith(kept), "the kept part is not a prefix of the stored text");
  assert.equal(source, id);
  assert.equal(kept.length + Number(omitted), chunk.textLength, "the marker miscounts what was left out");
  assert.ok(chunk.textLength >= TEXT.long.length);
});

scenario("query.block", {}, async () => {
  const { notes } = seed.sandboxes;
  const query = `ledger cutover incident review ${token("inc")}`;
  const text = (await notes.run(["query", query])).stdout;
  const { additionalContext } = parseStdoutJson((await notes.run(["query", "--json", query])).stdout);
  for (const block of [text, additionalContext]) {
    assert.match(block, /^<hydradb-context>/);
    assert.ok(block.includes(TEXT.long), "the query output does not carry the long note whole");
  }
});

scenario("recall.inject.long", {}, async () => {
  const { notes } = seed.sandboxes;
  const result = await runHook(notes, "user-prompt-submit", hookInput.userPromptSubmit(notes, `${SESSION_ID}-c`, `Summarise the ledger cutover incident review ${token("inc")}`));
  assertHookContract("user-prompt-submit", result);
  const context = parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes(TEXT.long), "the long note was not injected whole");
  assertWithin(context, HOST_LIMITS.hookLimit);
});

scenario("recall.caps.block", {}, async () => {
  const { notes } = seed.sandboxes;
  const result = await runHook(
    notes,
    "user-prompt-submit",
    hookInput.userPromptSubmit(notes, `${SESSION_ID}-b`, `payments ${token("pay")} standups ${token("std")} rollback ${token("own")} ledger ${token("inc")}`),
    { env: { HYDRADB_MAX_CONTEXT_CHARS: "1200" } }
  );
  assertHookContract("user-prompt-submit", result);
  const context = parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.length <= 1200, `block is ${context.length} characters`);
  const lastRecall = parseStdoutJson((await notes.run(["last-recall", "--json"])).stdout);
  const shown = (context.match(/^### \d+\. .*$/gm) || []).length;
  assert.ok(lastRecall.memoryCount > shown, "the block cap did not cut anything; the scenario needs more recalled text");
  assert.match(context, /truncated|omitted|more results|\d+ more/i, `the block shows ${shown} of ${lastRecall.memoryCount} recalled chunks and does not say so`);
});

scenario("capture.stop.session", { covers: ["hook:Stop:stop"] }, async () => {
  assertHookContract("user-prompt-submit", seed.runs.promptBefore);
  assertHookContract("stop", seed.runs.stop);
  assert.equal(seed.runs.stop.stdout, "");
  const session = seed.runs.stopState.sessions[SESSION_ID];
  assert.deepEqual(session.pendingCaptures, [], "a capture is still queued after a good Stop");
  assert.ok(session.lastSessionTranscriptHash, "the session upsert was not recorded");
  const inspected = await api.inspect(seed.database, seed.ids.session);
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.data.content, expectedTranscript(seed.sandboxes.session));
});

scenario("capture.stop.turn", {}, async () => {
  const inspected = await api.inspect(seed.database, seed.ids.turn);
  assert.equal(inspected.status, 200);
  const content = JSON.stringify(inspected.body.data.content);
  assert.ok(content.includes(token("dep")), "the captured turn does not hold the conversation");
  assert.ok(content.includes("Tuesday afternoon"), "the captured turn lost the assistant reply");
});

scenario("ingest.session", { covers: ["cmd:ingest --session"] }, () => {
  const result = seed.runs.saveSession;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(parseStdoutJson(result.stdout), { sessionId: SESSION_ID, turnCount: 1, sourceId: `claude-session:${SESSION_ID}:memory` });
});

scenario("alias.save_session", { covers: ["alias:save-session"] }, () => {
  const result = seed.runs.saveSessionAlias;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /"save-session" is deprecated; use "ingest"/);
  assert.equal(parseStdoutJson(result.stdout).sourceId, `claude-session:${SESSION_ID}:memory`);
});

async function assertKnowledgeStored(relPath, text) {
  const id = seed.ids.knowledge[relPath];
  assert.ok(id, `${relPath} was not stored as knowledge`);
  const inspected = await api.inspect(seed.database, id);
  assert.equal(inspected.status, 200);
  const stored = JSON.parse(inspected.body.data.content);
  assert.equal(stored.content.text, text.trim(), `${relPath} content changed on the way in`);
  assert.equal(stored.title, relPath);
  assert.equal(stored.source, "claude-code-plugin");
  assert.deepEqual(stored.tenant_metadata, { workspace: seed.sandboxes.workspace.workspaceName, relative_path: relPath, extension: ".md" });
  assert.deepEqual(stored.document_metadata, { size_bytes: Buffer.byteLength(text), plugin: "hydradb" });
}

scenario("ingest.knowledge.text", { covers: ["hook:SessionStart:session-sync-hook"] }, async () => {
  assertHookContract("session-sync-hook", seed.runs.sessionSync);
  const tracked = Object.values(seed.runs.sessionSyncState.files).map((file) => `${file.relPath}:${file.target}`).sort();
  assert.deepEqual(tracked, ["CLAUDE.md:knowledge", "docs/guide.md:knowledge", "notes/gone.md:knowledge"]);
  await assertKnowledgeStored("CLAUDE.md", TEXT.claude);
  await assertKnowledgeStored("docs/guide.md", TEXT.guide);
});

scenario("ingest.knowledge.post_tool_use", { covers: ["hook:PostToolUse:post-tool-use"] }, async () => {
  assertHookContract("post-tool-use", seed.runs.postToolUse);
  assert.ok(Object.values(seed.runs.postToolUseState.files).some((file) => file.relPath === "docs/new.md"));
  await assertKnowledgeStored("docs/new.md", TEXT.added);
});

scenario("ingest.workspace.unchanged", { covers: ["cmd:ingest"] }, () => {
  const summary = parseStdoutJson(seed.runs.unchangedJson.stdout);
  assert.equal(summary.synced, 0);
  assert.deepEqual(summary.errors, []);
  assert.deepEqual(summary.skippedFiles.filter((file) => file.reason === "unchanged").map((file) => file.path).sort(), ["CLAUDE.md", "docs/guide.md", "docs/new.md", "notes/gone.md"]);
  assert.match(seed.runs.unchangedText.stdout, /^synced: 0$/m);
  assert.match(seed.runs.unchangedText.stdout, /^errors: none$/m);
});

scenario("ingest.workspace.force", { covers: ["cmd:ingest --force"] }, async () => {
  const summary = parseStdoutJson(seed.runs.force.stdout);
  assert.equal(summary.synced, 4, JSON.stringify(summary.errors));
  assert.equal(summary.syncedAs.knowledge, 4);
  assert.deepEqual(summary.errors, []);
  await assertKnowledgeStored("docs/guide.md", TEXT.guide);
});

scenario("ingest.workspace.memory", { covers: ["alias:sync-workspace"] }, async () => {
  const result = seed.runs.syncAlias;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /"sync-workspace" is deprecated; use "ingest"/);
  assert.equal(parseStdoutJson(result.stdout).syncedAs.memory, 1);
  const inspected = await api.inspect(seed.database, seed.ids.memoryDoc);
  assert.equal(inspected.body.data.content, TEXT.memoryDoc.trim());
});

scenario("alias.reindex", { covers: ["alias:reindex"] }, () => {
  const result = seed.runs.reindexAlias;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /"reindex" is deprecated; use "ingest"/);
  assert.equal(parseStdoutJson(result.stdout).synced, 1);
});

scenario("doctor.output", { covers: ["cmd:doctor"] }, async () => {
  const { notes } = seed.sandboxes;
  const json = parseStdoutJson((await notes.run(["doctor", "--json"])).stdout);
  assert.equal(json.configured, true);
  assert.equal(json.resolvedConfig.tenantId, seed.database);
  assert.equal(json.resolvedConfig.apiBaseUrl, BASE_URL.replace(/\/+$/, ""));
  assert.deepEqual(json.errors, []);
  const text = await notes.run(["doctor"]);
  assertNoKey(text);
  assert.match(text.stdout, new RegExp(`^tenantId: ${seed.database}$`, "m"));
});

scenario("alias.status", { covers: ["alias:status"] }, async () => {
  const result = await seed.sandboxes.notes.run(["status", "--json"]);
  assert.match(result.stderr, /"status" is deprecated; use "doctor"/);
  assert.equal(parseStdoutJson(result.stdout).configured, true);
});

scenario("query.error.http", {}, async () => {
  const missing = `${seed.database}-missing`;
  const result = await seed.sandboxes.notes.run(["query", "--json", "anything"], { env: { HYDRADB_DATABASE: missing } });
  assert.equal(result.code, 0);
  const [error] = parseStdoutJson(result.stdout).errors;
  assert.match(error || "", /404/);
  assert.ok(error.includes(`Database '${missing}' not found`), error);
  const hook = await runHook(seed.sandboxes.notes, "user-prompt-submit", hookInput.userPromptSubmit(seed.sandboxes.notes, `${SESSION_ID}-e`, "anything at all here"), { env: { HYDRADB_DATABASE: missing } });
  assertHookContract("user-prompt-submit", hook);
  assert.match(parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext, /note: recall was unavailable \(\/query failed with 404/);
});

scenario("query.burst", {}, async () => {
  const { notes } = seed.sandboxes;
  const queries = Array.from({ length: 20 }, (_, i) => `burst ${i} payments ${token("pay")}`);
  const runs = await Promise.all(queries.map((query) => notes.run(["query", "--json", query], { timeoutMs: 60000 })));
  runs.forEach((result, i) => {
    assert.ok(!result.timedOut, `call ${i} hung`);
    assert.equal(result.code, 0, `call ${i}: ${result.stderr}`);
    const payload = parseStdoutJson(result.stdout);
    assert.equal(payload.query, queries[i], `call ${i} got another call's answer`);
    for (const error of payload.errors) assert.match(error, /429/, `call ${i} failed with something other than a rate limit: ${error}`);
    if (!payload.errors.length) assertRecalledWhole(payload, seed.ids.noteByText[TEXT.note], TEXT.note);
  });
});

scenario("delete.item", {}, async () => {
  const { workspace, memws } = seed.sandboxes;
  await workspace.removeFile("notes/gone.md");
  const knowledgeRun = await workspace.run(["ingest", "--json"]);
  const knowledge = parseStdoutJson(knowledgeRun.stdout);
  assert.deepEqual(knowledge.errors, []);
  assert.deepEqual(knowledge.deletedFiles.map((file) => [file.path, file.target, file.reason]), [["notes/gone.md", "knowledge", "deleted"]]);

  await memws.removeFile("CLAUDE.md");
  const memory = parseStdoutJson((await memws.run(["ingest", "--json"])).stdout);
  assert.deepEqual(memory.errors, []);
  assert.deepEqual(memory.deletedFiles.map((file) => [file.path, file.target]), [["CLAUDE.md", "memory"]]);

  for (const id of [seed.ids.knowledge["notes/gone.md"], seed.ids.memoryDoc]) {
    await poll(`${id} to be gone`, async () => (await api.inspect(seed.database, id)).status === 404, { timeoutMs: 60000 });
  }
  const remaining = (await api.listSources(seed.database, "knowledge")).map((item) => item.title);
  assert.ok(!remaining.includes("notes/gone.md"), "the deleted file is still listed");
  assert.ok(remaining.includes("docs/guide.md"), "the delete removed a file it should have kept");
});

test("surface.completeness", { skip: LIVE ? false : "HYDRADB_E2E is not 1" }, () => {
  const { missing, stale } = coverageGaps(covered, EXCLUDED);
  const status = missing.length || stale.length ? "fail" : "pass";
  results.record({ id: "surface.completeness", status, ...(status === "fail" ? { detail: `missing: ${missing.join(", ")}; stale: ${stale.join(", ")}` } : {}) });
  assert.deepEqual(missing, [], `registered with no live scenario: ${missing.join(", ")}`);
  assert.deepEqual(stale, [], `scenarios or exclusions for keys the plugin no longer registers: ${stale.join(", ")}`);
});
