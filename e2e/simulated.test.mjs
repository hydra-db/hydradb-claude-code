// Simulated tier: the shipped hooks and commands run as subprocesses against e2e/simulator.mjs.
// Offline, no secrets. Runs inside `npm run check`.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";

import { ingestBodyViolations } from "./lib/accepted.mjs";
import { HARNESS_HEADER } from "./lib/api.mjs";
import { createSandbox, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook } from "./lib/sandbox.mjs";
import { coverageGaps, registeredHooks } from "./lib/surface.mjs";
import { HOST as HOST_LIMITS } from "../scripts/lib/host.mjs";
import { FAMILIES, FIXTURES, RESULTS, startSimulator } from "./simulator.mjs";

const KEY = `hdb_sim_${crypto.randomBytes(12).toString("hex")}`;
const COMMAND_BUDGET_MS = 10000;
const HOOKS = Object.fromEntries(registeredHooks().map((hook) => [hook.subcommand, hook]));

const archive = [];
const covered = new Set();

function runProcess(command, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Give `body` its own simulator and sandbox; every request it records joins the archive. */
async function isolated(label, env, body) {
  const sim = await startSimulator({ slowMs: 3000 });
  const sb = await sandbox(sim, label, env);
  const reset = () => {
    archive.push(...sim.requests);
    sim.clear();
  };
  try {
    return await body({ sim, sb, reset });
  } finally {
    reset();
    await sim.close();
    await sb.cleanup();
  }
}

async function sandbox(sim, label, extra = {}) {
  return createSandbox(label, {
    HYDRADB_API_KEY: KEY,
    HYDRADB_DATABASE: "sim-db",
    HYDRADB_COLLECTION: "",
    HYDRADB_BASE_URL: sim.url,
    HYDRADB_REQUEST_TIMEOUT_MS: "1000",
    HYDRADB_WRITE_TIMEOUT_MS: "1000",
    ...extra
  });
}

/** What Claude Code requires of every hook run: never block, never hang, valid output. */
function assertHookContract(subcommand, run) {
  const hook = HOOKS[subcommand];
  assert.ok(!run.timedOut, `${subcommand} was killed after hanging`);
  assert.ok(run.durationMs < hook.timeoutMs, `${subcommand} took ${run.durationMs}ms, budget ${hook.timeoutMs}ms`);
  assert.notEqual(run.code, 2, `${subcommand} exited 2, which blocks the session: ${run.stderr}`);
  if (!hook.async) {
    assert.equal(run.code, 0, `${subcommand} must exit 0; stderr: ${run.stderr}`);
  }
  const output = parseStdoutJson(run.stdout);
  if (output !== undefined) {
    assert.equal(typeof output, "object", `${subcommand} printed a non-object: ${run.stdout}`);
    assert.notEqual(output.decision, "block", `${subcommand} blocked the session`);
    assert.notEqual(output.continue, false, `${subcommand} stopped the session`);
    if (output.hookSpecificOutput) {
      assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
    }
  }
}

function assertCommandBounded(run) {
  assert.ok(!run.timedOut, "command was killed after hanging");
  assert.ok(run.durationMs < COMMAND_BUDGET_MS, `command took ${run.durationMs}ms`);
}

function assertNoKey(run) {
  assert.ok(!run.stdout.includes(KEY), "API key printed to stdout");
  assert.ok(!run.stderr.includes(KEY), "API key printed to stderr");
}

// ---- route family x simulated result ---------------------------------------------------

/**
 * Each driver puts one hook or command in front of one route family. `outcome` returns what
 * the surface told the user: the failure text it reported (empty when it reported none) and
 * whether it went on as if the write or read had succeeded.
 */
const DRIVERS = [
  {
    id: "query.json",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "--json", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, "query reports recall failures in its output, not its exit code");
      const json = parseStdoutJson(run.stdout);
      return { failure: json.errors.join(" | "), found: json.memory.chunks.length };
    }
  },
  {
    id: "query.text",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0);
      const errors = /^errors: (.*)$/m.exec(run.stdout)?.[1] || "";
      return { failure: errors, found: /^Memories:\n- none$/m.test(run.stdout) ? 0 : 1 };
    }
  },
  {
    id: "hook.user_prompt_submit",
    family: "query",
    covers: ["hook:UserPromptSubmit:user-prompt-submit", "cmd:last-recall"],
    async run(sb) {
      return runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sim-session", "when is the deploy window?"));
    },
    async outcome(sb, run) {
      assertHookContract("user-prompt-submit", run);
      const context = parseStdoutJson(run.stdout)?.hookSpecificOutput?.additionalContext || "";
      const lastRecall = parseStdoutJson((await sb.run(["last-recall", "--json"])).stdout);
      assert.equal(lastRecall.sessionId, "sim-session");
      const note = /^note: recall was unavailable \((.*)\)$/m.exec(context)?.[1] || "";
      assert.equal(note, lastRecall.errors.join(" | "), "the injected note and last-recall disagree");
      return { failure: note, found: lastRecall.memoryCount };
    }
  },
  {
    id: "ingest.note",
    family: "ingest",
    covers: ["cmd:ingest --note"],
    async run(sb) {
      return sb.run(["ingest", "--note", "The deploy window is Tuesday afternoon."]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 && /Stored memory/.test(run.stdout) };
    }
  },
  {
    id: "ingest.session",
    family: "ingest",
    covers: ["cmd:ingest --session"],
    async setup(sb) {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-save", "Summarise the release checklist for me please."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "sess-save", "The checklist has four steps, starting with the changelog."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    },
    async run(sb) {
      return sb.run(["ingest", "--session", "--json", "sess-save"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 };
    }
  },
  {
    id: "hook.stop",
    family: "ingest",
    covers: ["hook:Stop:stop"],
    env: { HYDRADB_CAPTURE_MODE: "both" },
    async setup(sb) {
      const prompt = hookInput.userPromptSubmit(sb, "sess-stop", "What did we decide about the deploy window?");
      await runHook(sb, "user-prompt-submit", prompt, { env: { HYDRADB_AUTO_RECALL: "false" } });
    },
    async run(sb) {
      return runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "We moved the deploy window to Tuesday afternoon."));
    },
    async outcome(sb, run) {
      assertHookContract("stop", run);
      assert.equal(run.stdout.trim(), "", "Stop prints nothing on success or failure");
      const session = (await sb.state()).sessions["sess-stop"];
      const queued = session.pendingCaptures || [];
      return {
        // The Stop hook documents its failure record as the retry queue, not a message.
        failure: queued.length === 1 && !session.lastSessionTranscriptHash ? "queued for retry" : "",
        stored: queued.length === 0
      };
    },
    // A failed capture stays queued and goes out with the next turn's Stop.
    async afterFailure(sb, sim, reset) {
      reset();
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-stop", "And who owns the rollback plan?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      const retry = await runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "Dana owns the rollback plan."));
      assertHookContract("stop", retry);
      const sent = sim.requests
        .filter((request) => request.family === "ingest")
        .flatMap((request) => JSON.parse(request.form.memories || "[]"));
      assert.ok(
        sent.some((item) => item.user_assistant_pairs?.[0]?.assistant === "We moved the deploy window to Tuesday afternoon."),
        "the queued turn was not retried"
      );
      assert.deepEqual((await sb.state()).sessions["sess-stop"].pendingCaptures, []);
    }
  },
  {
    id: "ingest.workspace",
    family: "ingest",
    covers: ["cmd:ingest"],
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      const summary = run.code === 0 ? parseStdoutJson(run.stdout) : null;
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? summary.errors.join(" | ") : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.post_tool_use",
    family: "ingest",
    covers: ["hook:PostToolUse:post-tool-use"],
    async run(sb) {
      const filePath = await sb.writeFile("docs/release.md", "# Release\nThe release train leaves on Thursdays.\n");
      const input = hookInput.postToolUse(sb, "sess-ptu", "Write", { file_path: filePath, content: "# Release" });
      return runHook(sb, "post-tool-use", input);
    },
    async outcome(sb, run) {
      assertHookContract("post-tool-use", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "docs/release.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.session_sync",
    family: "ingest",
    covers: ["hook:SessionStart:session-sync-hook"],
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return runHook(sb, "session-sync-hook", hookInput.sessionStart(sb, "sess-sync"));
    },
    async outcome(sb, run) {
      assertHookContract("session-sync-hook", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "ingest.workspace.delete",
    family: "delete",
    covers: ["cmd:ingest"],
    env: { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" },
    async setup(sb) {
      await sb.writeState({
        version: 1,
        files: { [path.join(sb.workspace, "gone.md")]: { digest: "d", relPath: "gone.md", target: "knowledge", chunkCount: 1, syncedAt: "2026-11-27T00:00:00.000Z" } },
        sessions: {},
        lastSessionId: "",
        lastRecall: null
      });
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, run.stderr);
      const summary = parseStdoutJson(run.stdout);
      const stillTracked = Object.values((await sb.state()).files).some((file) => file.relPath === "gone.md");
      return { failure: summary.errors.join(" | "), stored: !stillTracked };
    }
  }
];

const TRANSPORT = /timed out|timeout|reset|ECONNRESET|socket hang up|terminated|closed|refused/i;

function serverMessage(family, resultName) {
  const result = RESULTS[resultName];
  return result.recorded ? FIXTURES.families[family][resultName].body.error.message : result.message;
}

describe("route family x simulated result", { concurrency: 8 }, () => {
  for (const driver of DRIVERS) {
    for (const resultName of Object.keys(RESULTS)) {
      const isEmptyRead = resultName === "empty_list" && driver.family === "query";
      test(`${driver.family}.${resultName} via ${driver.id}`, async () =>
        isolated(driver.id.replace(/\W/g, "-"), driver.env, async ({ sim, sb, reset }) => {
          await driver.setup?.(sb);
          reset();
          sim.setResult(driver.family, resultName);
          const run = await driver.run(sb);
          assertNoKey(run);
          const outcome = await driver.outcome(sb, run);

          const requests = sim.requests.filter((request) => request.family === driver.family);
          assert.ok(requests.length >= 1, `no ${driver.family} request was sent`);
          if (FAMILIES[driver.family].write && RESULTS[resultName].ambiguous) {
            const bodies = requests.map((request) => request.raw);
            assert.equal(new Set(bodies).size, bodies.length, "a write with an ambiguous outcome was sent twice");
          } else {
            assert.ok(requests.length <= 3, `${requests.length} ${driver.family} requests for one call`);
          }

          if (isEmptyRead) {
            assert.equal(outcome.failure, "", "an empty result is not an error");
            assert.equal(outcome.found, 0, "an empty result must say nothing was found");
          } else {
            assert.ok(outcome.failure, "the failure was not reported");
            assert.ok(!outcome.stored, "the surface went on as if the write had succeeded");
            const status = RESULTS[resultName].status;
            if (status && status !== 200 && driver.id !== "hook.stop") {
              assert.match(outcome.failure, new RegExp(String(status)), "the report does not carry the status");
              const message = serverMessage(driver.family, resultName).slice(0, 60);
              const escaped = JSON.stringify(message).slice(1, -1);
              assert.ok(outcome.failure.includes(message) || outcome.failure.includes(escaped), `the report drops the server message: ${outcome.failure}`);
            }
            if (["reset", "timeout"].includes(resultName) && driver.id !== "hook.stop") {
              assert.match(outcome.failure, TRANSPORT, `the report gives no cause: "${outcome.failure.trim()}"`);
            }
          }

          if (driver.afterFailure && !isEmptyRead) {
            await driver.afterFailure(sb, sim, reset);
          }
          driver.covers.forEach((key) => covered.add(key));
        })
      );
    }
  }
});

// ---- every registered hook and command against good answers ---------------------------

describe("every hook and command against good answers", { concurrency: 8 }, () => {
  const happy = [
    { key: "hook:SessionStart:session-start", run: (sb) => runHook(sb, "session-start", hookInput.sessionStart(sb, "h1")), check: (run, sim) => {
      assertHookContract("session-start", run);
      assert.match(parseStdoutJson(run.stdout).hookSpecificOutput.additionalContext, /HydraDB is active for workspace/);
    } },
    { key: "cmd:doctor", run: (sb) => sb.run(["doctor", "--json"]), check: (run, sim) => {
      const doctor = parseStdoutJson(run.stdout);
      assert.equal(doctor.configured, true);
      assert.equal(doctor.resolvedConfig.apiBaseUrl, sim.url);
      assert.equal(sim.requests.length, 0, "doctor makes no request");
    } },
    { key: "alias:status", run: (sb) => sb.run(["status"]), check: (run, sim) => {
      assert.match(run.stdout, /^configured: true$/m);
      assert.match(run.stderr, /"status" is deprecated; use "doctor"/);
    } },
    { key: "alias:search", run: (sb) => sb.run(["search", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"search" is deprecated; use "query"/);
    } },
    { key: "alias:recall", run: (sb) => sb.run(["recall", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"recall" is deprecated; use "query"/);
    } },
    { key: "alias:remember", run: (sb) => sb.run(["remember", "Standups", "moved", "to", "ten."]), check: (run, sim) => {
      assert.equal(run.code, 0, run.stderr);
      assert.equal(JSON.parse(sim.requests[0].form.memories)[0].text, "Standups moved to ten.");
      assert.match(run.stderr, /"remember" is deprecated; use "ingest"/);
    } },
    { key: "alias:save-session", setup: async (sb) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "h-save", "Please list the open release blockers."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "h-save", "Two blockers remain: the migration and the docs."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    }, run: (sb) => sb.run(["save-session", "--json", "h-save"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).sourceId, "claude-session:h-save:memory");
      assert.match(run.stderr, /"save-session" is deprecated; use "ingest"/);
    } },
    { key: "alias:sync-workspace", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["sync-workspace", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"sync-workspace" is deprecated; use "ingest"/);
    } },
    { key: "alias:reindex", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["reindex", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"reindex" is deprecated; use "ingest"/);
    } },
    { key: "cmd:ingest --force", setup: async (sb) => {
      await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
      await sb.run(["ingest", "--json"]);
    }, run: async (sb) => {
      const unchanged = parseStdoutJson((await sb.run(["ingest", "--json"])).stdout);
      assert.equal(unchanged.synced, 0, "an unchanged file is not re-sent without --force");
      return sb.run(["ingest", "--json", "--force"]);
    }, check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.equal(sim.count("ingest"), 1, "--force re-sends the unchanged file");
    } }
  ];

  for (const entry of happy) {
    test(`${entry.key} succeeds`, async () =>
      isolated("happy", {}, async ({ sim, sb, reset }) => {
        await entry.setup?.(sb);
        reset();
        const run = await entry.run(sb, sim);
        assertNoKey(run);
        assert.ok(!run.timedOut && run.code === 0, `exit ${run.code}: ${run.stderr}`);
        await entry.check(run, sim);
        covered.add(entry.key);
      })
    );
  }

  test("recall output carries stored text whole when it is under the caps", async () =>
    isolated("whole", {}, async ({ sim, sb }) => {
      const stored = Array.from({ length: 6 }, (_, i) => `Fact ${i + 1}: the ledger service rotates its signing certificate on the first Monday of each quarter.`).join(" ");
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      sim.setQueryChunks("memory", [{ ...recorded, chunk_content: stored, extra_context_ids: null }]);
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger certificate"])).stdout);
      assert.equal(json.memory.chunks[0].text, stored, "query --json changed the stored text");
      const text = (await sb.run(["query", "ledger certificate"])).stdout;
      assert.ok(text.includes(`: ${stored}\n`), "query changed the stored text");
      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "w1", "When does the ledger certificate rotate?"));
      assertHookContract("user-prompt-submit", hook);
      assert.ok(parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext.includes(`\n${stored}\n`), "the injected context changed the stored text");
    })
  );

  test("recall output marks what the caps cut", async () =>
    isolated("caps", { HYDRADB_MAX_CONTEXT_CHARS: "1200" }, async ({ sim, sb }) => {
      const stored = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the ledger cutover was verified.`).join(" ");
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      const chunks = [1, 2, 3].map((n) => ({ ...recorded, id: `memory-${n}`, chunk_uuid: `memory-${n}_chunk`, chunk_content: stored, extra_context_ids: null }));
      sim.setQueryChunks("memory", chunks);
      const marker = (text) => /^([\s\S]*) \[truncated: (\d+) more characters; source (\S+)\]$/.exec(text);

      const [first] = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout).memory.chunks;
      const cut = marker(first.text);
      assert.ok(cut, `query --json cut the chunk without saying so: ${first.text.slice(-80)}`);
      assert.ok(first.text.length <= 1200 && stored.startsWith(cut[1]));
      assert.equal(cut[1].length + Number(cut[2]), stored.length);
      assert.equal(first.textLength, stored.length);
      assert.equal(cut[3], "memory-1");

      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "c1", "How was the ledger cutover verified?"));
      assertHookContract("user-prompt-submit", hook);
      const context = parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext;
      assert.ok(context.length <= 1200, `block is ${context.length} characters`);
      const chunkCut = /\[truncated: (\d+) more characters; source memory-1\]/.exec(context);
      assert.ok(chunkCut, "the 700 character chunk cap cut the note and the block does not say so");
      // Chunk 2 is cut by the block cap and chunk 3 never starts.
      assert.match(context, /\nChunk 2\n[\s\S]* \[truncated: \d+ more characters, 1 more result not shown; query HydraDB for the rest\]\n<\/hydradb-context>$/);
    })
  );

  // `count` results of about `size` characters, as HydraDB renders them, and a fact that is in no result.
  const FACT = "- **team** -decided→ **HERON-77** (relevance 0.02)";
  const answerOf = (count, size) => {
    const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
    const chunks = Array.from({ length: count }, (_, i) => ({
      ...recorded,
      id: `memory-${i + 1}`,
      chunk_uuid: `memory-${i + 1}_chunk`,
      chunk_content: `START-${i + 1} ${"This step was verified by the team. ".repeat(size / 36)}END-${i + 1}`,
      extra_context_ids: null
    }));
    const llmPrompt = [
      "# Instructions\n\nThis is the response markdown for the query: ledger cutover\n\n## Results\n\nThe chunks retrieved for this query, ranked by relevance to it. Cite them by number, e.g. [1].\n",
      chunks.map(({ id, chunk_content: text }, i) => `### ${i + 1}. Session\n- **Relevance:** 0.71 · **Type:** memory\n- **Id:** ${id}\n\n**Original content:**\n${text}\n`).join("\n---\n\n"),
      `\n## Related facts\n\nFacts from the knowledge graph that connect entities in the results.\n\n${FACT}`
    ].join("\n");
    return { chunks, llmPrompt };
  };
  const serve = (sim, count, size) => {
    const { chunks, llmPrompt } = answerOf(count, size);
    sim.setQueryChunks("memory", chunks, llmPrompt);
    return llmPrompt;
  };
  /** The numbers of the results that `text` has from the first to the last character. */
  const wholeResults = (text) => [...text.matchAll(/START-(\d+) (?:This step was verified by the team\. )+END-\1\n/g)].map((match) => Number(match[1]));
  const oneTo = (count) => Array.from({ length: count }, (_, i) => i + 1);
  const REST_FILE = /; read the whole text in (\S+)\]\n<\/hydradb-context>$/;
  const injected = async (sb, prompt = "How was the ledger cutover verified?") => {
    const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "p1", prompt));
    assertHookContract("user-prompt-submit", hook);
    return hook.stdout.trim() ? parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext : "";
  };

  // What the host passes to the model whole. The texts below are plain ASCII but for a few signs, so
  // a limit in bytes is close to one in characters.
  const { hookLimit, commandLimit } = HOST_LIMITS;
  const lengthOf = (limits) => limits?.characters ?? limits?.bytes ?? null;
  const assertWithin = (text, limits) => {
    if (limits?.characters) assert.ok(text.length <= limits.characters, `${text.length} characters`);
    if (limits?.bytes) assert.ok(Buffer.byteLength(text) <= limits.bytes, `${Buffer.byteLength(text)} bytes`);
  };
  /** The size of each of `count` results that together are about `times` the limit. */
  const sizeFor = (limits, count, times) => Math.round((lengthOf(limits) * times) / count);
  const inFile = async (block) => wholeResults(await fs.readFile(REST_FILE.exec(block)?.[1] ?? "no file named", "utf8"));

  test("recall injects HydraDB's llm_prompt whole", async () =>
    isolated("prompt", {}, async ({ sim, sb }) => {
      const llmPrompt = serve(sim, 5, hookLimit ? sizeFor(hookLimit, 5, 0.8) : 4000);
      assert.ok(llmPrompt.length > 7000);
      const context = await injected(sb);
      assertWithin(context, hookLimit);
      assert.ok(context.includes(`\n=== MEMORY CONTEXT ===\n${llmPrompt}\n</hydradb-context>`), "the block does not carry llm_prompt whole");
      assert.equal(parseStdoutJson((await sb.run(["last-recall", "--json"])).stdout).additionalContext, context);
    })
  );

  for (const env of hookLimit ? [{}, { HYDRADB_MAX_CONTEXT_CHARS: String(lengthOf(hookLimit) * 2) }] : []) {
    test(`recall above the limit of the host keeps complete results and puts the rest in a file ${JSON.stringify(env)}`, async () =>
      isolated("prompt-long", { ...env, HYDRADB_MAX_MEMORY_RESULTS: "12" }, async ({ sim, sb }) => {
        serve(sim, 12, sizeFor(hookLimit, 12, 2));
        const { transcript_path: transcript } = hookInput.userPromptSubmit(sb, "p1", "");
        if (HOST_LIMITS.sessionOutputs) await fs.mkdir(path.dirname(transcript), { recursive: true });
        const context = await injected(sb);
        assertWithin(context, hookLimit);
        const inline = wholeResults(context);
        assert.deepEqual(inline, oneTo(inline.length));
        assert.ok(inline.length >= 4, `only ${inline.length} results are inline`);
        assert.ok(context.includes(FACT));
        assert.doesNotMatch(context, new RegExp(`START-${inline.length + 1} `));
        assert.deepEqual(await inFile(context), oneTo(12));
        // The session folder of the host, which the model may read without asking, or the plugin's own.
        const folder = HOST_LIMITS.sessionOutputs ? path.join(transcript.replace(/\.jsonl$/, ""), HOST_LIMITS.sessionOutputs) : path.join(sb.dataDir, "recall");
        assert.equal(path.dirname(REST_FILE.exec(context)[1]), folder);
      })
    );
  }

  test("recall uses the configured Claude session root before the transcript is written", { skip: !HOST_LIMITS.sessionOutputs }, async () =>
    isolated("prompt-session-dir", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      serve(sim, 6, 1700);
      const configDir = path.join(sb.home, "custom-config");
      const transcriptPath = path.join(configDir, "projects", sb.workspaceName, "p1.jsonl");
      await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
      const input = { ...hookInput.userPromptSubmit(sb, "p1", "How was the ledger cutover verified?"), transcript_path: transcriptPath };
      const hook = await runHook(sb, "user-prompt-submit", input, { env: { CLAUDE_CONFIG_DIR: configDir } });
      const context = parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext;
      assert.deepEqual(await inFile(context), oneTo(6));
      assert.equal(path.dirname(REST_FILE.exec(context)[1]), path.join(path.dirname(transcriptPath), "p1", HOST_LIMITS.sessionOutputs));
    })
  );

  test("recall uses plugin data for unverifiable or linked session paths", { skip: !HOST_LIMITS.sessionOutputs }, async () =>
    isolated("prompt-unverified", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      serve(sim, 6, 1700);
      const input = hookInput.userPromptSubmit(sb, "p1", "How was the ledger cutover verified?");
      const trustedDir = path.dirname(input.transcript_path);
      const otherDir = path.join(sb.base, "other");
      const linkedProject = path.join(path.dirname(trustedDir), "linked");
      const sessionDir = path.join(trustedDir, "p1");
      await fs.mkdir(trustedDir, { recursive: true });
      await fs.mkdir(otherDir);
      await fs.symlink(otherDir, linkedProject, "dir");
      for (const transcriptPath of [
        path.join(otherDir, "p1.jsonl"),
        path.join(trustedDir, "different-session.jsonl"),
        path.join(linkedProject, "p1.jsonl"),
        path.join(path.dirname(trustedDir), "missing-project", "p1.jsonl")
      ]) {
        const hook = await runHook(sb, "user-prompt-submit", { ...input, transcript_path: transcriptPath });
        const context = parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext;
        assert.deepEqual(await inFile(context), oneTo(6));
        assert.equal(path.dirname(REST_FILE.exec(context)[1]), path.join(sb.dataDir, "recall"));
      }
      await fs.symlink(path.join(otherDir, "p1.jsonl"), input.transcript_path);
      assert.equal(path.dirname(REST_FILE.exec(await injected(sb))[1]), path.join(sb.dataDir, "recall"));
      await fs.unlink(input.transcript_path);
      await fs.mkdir(sessionDir);
      await fs.symlink(otherDir, path.join(sessionDir, HOST_LIMITS.sessionOutputs), "dir");
      const context = await injected(sb);
      assert.deepEqual(await inFile(context), oneTo(6));
      assert.equal(path.dirname(REST_FILE.exec(context)[1]), path.join(sb.dataDir, "recall"));
      assert.deepEqual(await fs.readdir(otherDir), []);
    })
  );

  test("without a transcript the file is in the plugin's data folder, and old files go", async () =>
    isolated("prompt-data", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      serve(sim, 12, 1700);
      const old = path.join(sb.dataDir, "recall", "hydradb-recall-00000000-0000-4000-8000-000000000000.txt");
      const unrelated = path.join(sb.dataDir, "recall", "keep.txt");
      await fs.mkdir(path.dirname(old));
      await fs.writeFile(old, "old");
      await fs.utimes(old, new Date(0), new Date(0));
      await fs.writeFile(unrelated, "keep");
      await fs.utimes(unrelated, new Date(0), new Date(0));
      const { transcript_path, ...input } = hookInput.userPromptSubmit(sb, "p1", "How was the ledger cutover verified?");
      const hook = await runHook(sb, "user-prompt-submit", input);
      const file = REST_FILE.exec(parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext)?.[1];
      assert.equal(path.dirname(file || ""), path.join(sb.dataDir, "recall"));
      assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), [".gitignore", path.basename(file), "keep.txt"]);
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    })
  );

  test("when no file can be written the block does not name one", async () =>
    isolated("prompt-nofile", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      serve(sim, 12, 1700);
      const { transcript_path: transcript } = hookInput.userPromptSubmit(sb, "p1", "");
      if (HOST_LIMITS.sessionOutputs) {
        const blocked = transcript.replace(/\.jsonl$/, "");
        await fs.mkdir(path.dirname(blocked), { recursive: true });
        await fs.writeFile(blocked, "not a folder");
        assert.deepEqual(await inFile(await injected(sb)), oneTo(12));
        await fs.rm(path.join(sb.dataDir, "recall"), { recursive: true });
      }
      await fs.writeFile(path.join(sb.dataDir, "recall"), "not a folder");
      assert.match(await injected(sb), /\n\[truncated: 10 of 12 results not shown in full; query HydraDB for the rest\]\n<\/hydradb-context>$/);
    })
  );

  test("maxContextChars shortens the block when the user sets it", async () =>
    isolated("prompt-cap", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      serve(sim, 6, 1700);
      const context = await injected(sb);
      assert.ok(context.length <= 5000, `the block is ${context.length} characters`);
      assert.deepEqual(wholeResults(context), [1, 2]);
      assert.deepEqual(await inFile(context), oneTo(6));
    })
  );

  test("maxContextChars below its minimum still limits the text", async () =>
    isolated("prompt-cap-invalid", { HYDRADB_MAX_CONTEXT_CHARS: "300" }, async ({ sim, sb }) => {
      serve(sim, 6, 1700);
      const context = await injected(sb);
      assert.ok(context.length > 4000 && context.length <= 7000, `the block is ${context.length} characters`);
    })
  );

  test("a nonnumeric maxContextChars reports its error and still limits the text", async () =>
    isolated("prompt-cap-invalid-number", { HYDRADB_MAX_CONTEXT_CHARS: "not-a-number" }, async ({ sim, sb }) => {
      serve(sim, 6, 1700);
      const context = await injected(sb);
      assert.ok(context.length > 4000 && context.length <= 7000, `the block is ${context.length} characters`);
      const status = await sb.run(["status", "--json"]);
      const payload = parseStdoutJson(status.stdout);
      assert.equal(payload.resolvedConfig.maxContextChars, 7000);
      assert.ok(payload.errors.includes("maxContextChars must be a number"));
    })
  );

  test("query and query --json give every result and fact whole", async () =>
    isolated("query-prompt", { HYDRADB_MAX_CONTEXT_CHARS: "1200" }, async ({ sim, sb }) => {
      const llmPrompt = serve(sim, 6, 1700);
      const text = (await sb.run(["query", "ledger cutover"])).stdout;
      assert.match(text, /^<hydradb-context>\n[\s\S]*<\/hydradb-context>\n$/);
      assert.ok(text.includes(`\n${llmPrompt}\n`), "query does not print llm_prompt whole");
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout);
      assert.equal(json.additionalContext, text.trim(), "query --json does not carry the same text");
      assert.equal(json.memory.chunks.length, 6);
      assert.equal(json.memory.llmPrompt, undefined, "llm_prompt is in the output twice");
    })
  );

  test("query stays within the limit of the host, and query --json is whole", { skip: commandLimit ? false : "the host has no limit" }, async () =>
    isolated("query-long", { HYDRADB_MAX_MEMORY_RESULTS: "30" }, async ({ sim, sb }) => {
      const llmPrompt = serve(sim, 30, sizeFor(commandLimit, 30, 1.8));
      const { stdout } = await sb.run(["query", "ledger cutover"]);
      assertWithin(stdout, commandLimit);
      assert.ok(wholeResults(stdout).length >= 12, `only ${wholeResults(stdout).length} results are inline`);
      assert.deepEqual(await inFile(stdout.trim()), oneTo(30));
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout);
      assert.ok(json.additionalContext.includes(`\n${llmPrompt}\n`));
    })
  );

  test("a text in another script stays within the limit of the host", { skip: hookLimit ? false : "the host has no limit" }, async () =>
    isolated("prompt-script", {}, async ({ sim, sb }) => {
      const { chunks, llmPrompt } = answerOf(12, sizeFor(hookLimit, 12, 2));
      sim.setQueryChunks("memory", chunks, llmPrompt.replaceAll("This step was", "この手順は😀"));
      const context = await injected(sb);
      assertWithin(context, hookLimit);
      assert.match(context, /END-1\n/);
      assert.match(context, REST_FILE);
    })
  );

  test("recall with no results injects nothing, and query says that nothing was found", async () =>
    isolated("prompt-empty", {}, async ({ sim, sb }) => {
      sim.setResult("query", "empty_list");
      assert.equal(await injected(sb), "");
      assert.match((await sb.run(["query", "ledger cutover"])).stdout, /^Memories:\n- none$/m);
      assert.equal(parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout).additionalContext, undefined);
    })
  );

  test("a multiline search echo alone is empty, but facts alongside it are not", async () =>
    isolated("prompt-multiline-empty", {}, async ({ sim, sb }) => {
      const query = `${"ledger cutover ".repeat(30).trim()}\n\nWhen was it verified?`;
      const echo = `# Instructions\n\nThis is the response markdown for the query: ${query}\n\n`;
      const empty = "No results found for this query.";
      sim.setQueryResponse("memory", { success: true, data: { chunks: [], llm_prompt: echo + empty } });
      assert.equal(await injected(sb, query), "");
      assert.match((await sb.run(["query", query])).stdout, /^Memories:\n- none$/m);
      assert.equal(parseStdoutJson((await sb.run(["query", "--json", query])).stdout).additionalContext, undefined);
      sim.setQueryResponse("memory", {
        success: true,
        data: { chunks: [], llm_prompt: `${echo}## Related facts\n\n${FACT}\n\n${empty}` }
      });
      assert.ok((await injected(sb, query)).includes(FACT));
    })
  );

  test("recall keeps safe facts and redacts table cells and both warning lists on every output", async () =>
    isolated("prompt-safe-table", { HYDRADB_MAX_CONTEXT_CHARS: "3000" }, async ({ sim, sb }) => {
      const { chunks, llmPrompt } = answerOf(4, 1300);
      const values = { service: "ledger", db_pwd: "dummy-pwd", app_passwd: "dummy-passwd", credentials: "dummy-credential" };
      const table = "## Table query\n\n| service | db\\_pwd | app\\_passwd | credentials |\n| --- | --- | --- | --- |\n"
        + `| ${Object.values(values).join(" | ")} |\n\n`;
      const common = { code: "PARTIAL", message: "Some results were unavailable" };
      sim.setQueryResponse("memory", {
        success: true,
        data: { chunks, llm_prompt: `${table}${llmPrompt}`, tabular_data: { records: [values] }, warnings: [common, { code: "ENGINE", pwd: "dummy-data-credential" }] },
        meta: { warnings: [{ message: common.message, code: common.code }, { code: "ENVELOPE", rawCredentials: "dummy-meta-credential" }] }
      });
      const hook = await injected(sb);
      const exported = await sb.run(["query", "--json", "ledger cutover"]);
      const json = parseStdoutJson(exported.stdout);
      const plain = (await sb.run(["query", "ledger cutover"])).stdout;
      const file = await fs.readFile(REST_FILE.exec(hook)?.[1] ?? "no file named", "utf8");
      for (const text of [hook, file, plain, exported.stdout]) {
        assert.doesNotMatch(text, /dummy-/);
        assert.ok(text.includes(FACT));
        for (const code of ["PARTIAL", "ENGINE", "ENVELOPE"]) assert.match(text, new RegExp(code));
      }
      for (const text of [file, plain, json.additionalContext]) {
        assert.match(text, /table credential cells redacted/);
        assert.match(text, /\| ledger \|/);
        assert.equal(text.match(/Some results were unavailable/g)?.length, 1);
      }
      assert.equal(json.memory.warnings.length, 3);
    })
  );

  test("a failed 200 query reports an error instead of placeholder hits", async () =>
    isolated("query-failed-envelope", {}, async ({ sim, sb }) => {
      const { chunks, llmPrompt } = answerOf(1, 200);
      sim.setQueryResponse("memory", { success: false, error: { message: "The search failed" }, data: { chunks, llm_prompt: llmPrompt } });
      const hook = await injected(sb);
      assert.match(hook, /note: recall was unavailable \(/);
      assert.doesNotMatch(hook, /START-1/);
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout);
      assert.deepEqual(json.memory.chunks, []);
      assert.match(json.errors.join(" "), /\/query failed.*The search failed/);
    })
  );

  test("a partial query failure reports a bounded diagnostic without failed response data", async () =>
    isolated("query-partial-http-error", { HYDRADB_SEARCH_MODE: "both" }, async ({ sim, sb }) => {
      serve(sim, 2, 1000);
      sim.setQueryResponse("knowledge", {
        success: false,
        data: { chunks: [{ chunk_content: "dummy failed result" }], password: "dummy-data-secret" },
        error: { message: `Knowledge search is temporarily unavailable. ${"Please retry. ".repeat(35)}tail-of-diagnostic`, pwd: "dummy-error-secret" },
        meta: { credentials: { value: "dummy-meta-secret" } }
      }, 503);
      const hook = await injected(sb);
      const plain = (await sb.run(["query", "ledger cutover"])).stdout;
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout);
      for (const block of [hook, plain, json.additionalContext]) {
        assert.ok(block.includes(FACT));
        assert.match(block, /a part of recall was unavailable \(\/query failed with 503: Knowledge search is temporarily unavailable\./);
        assert.doesNotMatch(block, /dummy-|dummy failed result|tail-of-diagnostic/);
      }
      assert.deepEqual(json.knowledge.chunks, []);
      assert.equal(json.errors.length, 1);
      assert.ok(json.errors[0].length <= "/query failed with 503: ".length + 160);
      assert.doesNotMatch(JSON.stringify(json), /dummy-|dummy failed result|tail-of-diagnostic/);
    })
  );

  test("recall shows a synced file's text, not the JSON HydraDB stores it in", async () =>
    isolated("prompt-both", { HYDRADB_SEARCH_MODE: "both" }, async ({ sb }) => {
      const context = await injected(sb, "When does the release train leave?");
      assert.match(context, /=== MEMORY CONTEXT ===\n# Instructions\n[\s\S]*\n=== KNOWLEDGE CONTEXT ===\n# Instructions\n/);
      assert.ok(context.includes("**Original content:**\n# Fixture\nThe release train leaves on Thursdays.\n"));
      assert.ok(!context.includes("acl_snapshot_signature"));
    })
  );

  test("Stop with stop_hook_active sends nothing", async () =>
    isolated("guard", { HYDRADB_CAPTURE_MODE: "both" }, async ({ sim, sb, reset }) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "g1", "What is the rollback plan for this release?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      reset();
      const run = await runHook(sb, "stop", hookInput.stop(sb, "g1", "Roll back by redeploying the previous tag.", { stopHookActive: true }));
      assertHookContract("stop", run);
      assert.equal(sim.requests.length, 0);
    })
  );

  test("ingest --note --json stores only the note text", async () =>
    isolated("note-json", {}, async ({ sim, sb }) => {
      const run = await sb.run(["ingest", "--note", "--json", "Standups", "moved", "to", "ten."]);
      assert.equal(run.code, 0, run.stderr);
      const stored = JSON.parse(sim.requests[0].form.memories)[0].text;
      assert.equal(stored, "Standups moved to ten.");
      assert.ok(parseStdoutJson(run.stdout), "--json printed no JSON");
    })
  );
});

// ---- whole-run checks ------------------------------------------------------------------

describe("whole run", () => {
  test("every registered hook and command ran in this tier", () => {
    const { missing, stale } = coverageGaps(covered);
    assert.deepEqual(missing, [], `no simulated scenario for: ${missing.join(", ")}`);
    assert.deepEqual(stale, [], `scenarios claim keys the plugin no longer registers: ${stale.join(", ")}`);
  });

  test("every ingest body uses only keys and types the API accepts", () => {
    const ingests = archive.filter((request) => request.family === "ingest");
    assert.ok(ingests.length > 20, `only ${ingests.length} ingest bodies were recorded`);
    const violations = ingests.flatMap((request) => ingestBodyViolations(request.form));
    assert.deepEqual([...new Set(violations)], []);
  });

  test("the plugin never sends the harness marker header", () => {
    const marked = archive.filter((request) => request.headers[HARNESS_HEADER.toLowerCase()] !== undefined);
    assert.equal(marked.length, 0);
  });

  test("npm run check sends no request from a configured shell", async () =>
    isolated("check-env", {}, async ({ sim }) => {
      // A developer shell configured for HydraDB; check.mjs passes it to its subprocesses.
      const run = await runProcess(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "check.mjs")], {
        cwd: PLUGIN_ROOT,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          HYDRADB_E2E_NESTED_CHECK: "1",
          HYDRADB_API_KEY: KEY,
          HYDRADB_DATABASE: "developer-db",
          HYDRADB_COLLECTION: "",
          HYDRADB_BASE_URL: sim.url,
          HYDRADB_REQUEST_TIMEOUT_MS: "1000"
        }
      });
      const sent = sim.requests.map((request) => `${request.method} ${request.path} database=${request.json?.database}`);
      assert.deepEqual(sent, [], "the unit checks reached the configured API");
      assert.equal(run.code, 0, run.stderr.slice(0, 400));
    })
  );
});
