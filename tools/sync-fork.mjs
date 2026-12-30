#!/usr/bin/env node
// Brings one HydraDB coding-agent plugin up to the Claude Code plugin's engine and gives it the
// Claude Code plugin's end-to-end suite, set up for its host (ENG-5298).
//
//   node sync-fork.mjs --cc <hydradb-claude-code checkout> --fork <fork checkout> --host <id> [--step <step>]
//
// Steps, each a superset of the one before it so a rerun converges on the same tree:
//   engine  Claude Code's engine files and unit checks, plus the fork additions (edit group `shared`)
//   label   engine, plus stored data labelled with the host instead of Claude Code (group `label`)
//   suite   label, plus e2e/ and the npm scripts, set up for the host (group `suite`, HOSTS)
//   all     suite, plus .github/workflows/e2e.yml
//
// It writes files and never commits. Proof that it reproduces a fork: clone the fork at its
// default branch, run `--step all`, and diff the tree against the fork's sync branch.
//
// Everything a fork keeps that Claude Code main does not have is an edit at the bottom of this
// file, with the reason it stays. An edit whose text Claude Code no longer has stops the run, so a
// change on Claude Code main surfaces here as a decision instead of drifting into a fork again.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// What differs per host. `suite` is written to e2e/lib/host.mjs and read by the suite; the rest
// shapes the engine and its unit checks.
//   name, source    the labels the plugin stores: memory titles and `source` on synced files
//   envPrefix       the legacy environment prefix the contract assigns to the host, or ""
//   setupAgent      the --agent id of `npx @hydradb/setup init` for the host
//   hookLimit       the longest text of a hook that the host passes to the model whole, as
//   commandLimit    { characters } or { bytes }, and the same for a command; null if not applied
//   manifests       the JSON manifests scripts/check.mjs parses
//   inlineHome      the home folder holding the host's inline plugin data
//   hooks           the host's hooks file, its layout (`nested` or `flat`), and for `flat` the
//                   events the host runs fire-and-forget
//   env.root/data   the variables the host sets for the plugin's root and data directories
//   output          the hook output shape the host reads (`nested` or `flat`)
//   commands        how the host's skills and commands start the engine (`node` or `runner`)
//   payloads        the stdin the host sends its hooks (`claude` or `cursor`)
//   hookCwd         the working directory per hook event when it is not the project (`plugin`)
//   check           the script the fork's check command starts first
//   known           live scenarios a host behaviour cannot pass, by finding id (findings-plugin-forks.md)
const HOSTS = {
  codex: {
    name: "Codex",
    source: "codex-plugin",
    envPrefix: "",
    setupAgent: "codex",
    hookLimit: { bytes: 10000 },
    commandLimit: null,
    manifests: ["plugin.json", ".codex-plugin/plugin.json"],
    inlineHome: ".codex",
    suite: {
      hooks: { file: "hooks/hooks.json", style: "nested" },
      // Codex sets PLUGIN_* and aliases CLAUDE_* (scripts/run-plugin.sh); the skills read CLAUDE_PLUGIN_ROOT.
      env: { root: ["PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT"], data: ["PLUGIN_DATA", "CLAUDE_PLUGIN_DATA"] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check.mjs",
      adapter: null
    }
  },
  grok: {
    name: "Grok Build",
    source: "grok-plugin",
    envPrefix: "",
    setupAgent: "generic",
    hookLimit: null,
    commandLimit: { bytes: 20000 },
    suite: {
      // Grok Build loads Claude Code plugins: hooks/hooks.json with CLAUDE_PLUGIN_ROOT (README.md).
      hooks: { file: "hooks/hooks.json", style: "nested" },
      env: { root: ["CLAUDE_PLUGIN_ROOT"], data: ["CLAUDE_PLUGIN_DATA"] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check-runner.mjs",
      adapter: null
    }
  },
  "muse-code": {
    name: "Muse Code",
    source: "muse-code-plugin",
    envPrefix: "",
    setupAgent: "generic",
    hookLimit: null,
    commandLimit: null,
    suite: {
      // Muse sets no plugin variables: its hooks run ./scripts/run-plugin.sh from the project and
      // its skills run ${CLAUDE_PLUGIN_ROOT:-.}/scripts/plugin.mjs, so the engine keeps its data there.
      // Its events include SessionStart, UserPromptSubmit, PostToolUse and Stop
      // (https://dev.meta.ai/docs/muse-code/extending#hooks), and it runs Claude plugins' hooks
      // (https://dev.meta.ai/docs/muse-code/changelog), so it is held to Claude Code's stdin.
      hooks: { file: ".muse/hooks.json", style: "nested" },
      env: { root: [], data: [] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check-runner.mjs",
      adapter: null
    }
  },
  cursor: {
    name: "Cursor",
    source: "cursor-plugin",
    envPrefix: "",
    setupAgent: "cursor",
    hookLimit: null,
    commandLimit: null,
    manifests: [".cursor-plugin/plugin.json", ".cursor-plugin/marketplace.json"],
    inlineHome: ".cursor",
    suite: {
      // https://cursor.com/docs/hooks: sessionStart is fire-and-forget, afterFileEdit has no output,
      // and a failed hook that does not exit 2 is logged and the action proceeds.
      hooks: { file: "hooks/hooks.json", style: "flat", async: ["sessionStart", "afterFileEdit"] },
      // Cursor sets CURSOR_PLUGIN_ROOT and no data variable (https://cursor.com/docs/plugins), so
      // the runner's CURSOR_PLUGIN_DATA mapping never applies; commands/*.md run
      // node "${CURSOR_PLUGIN_ROOT}/scripts/plugin.mjs".
      env: { root: ["CURSOR_PLUGIN_ROOT"], data: [] },
      output: "flat",
      commands: "node",
      // https://cursor.com/docs/hooks: plugin hooks run from the plugin's install directory,
      // except stop, which runs from the workspace root. scripts/cursor-hook.mjs maps this stdin
      // onto the engine's.
      payloads: "cursor",
      hookCwd: { sessionStart: "plugin", beforeSubmitPrompt: "plugin", afterFileEdit: "plugin", afterAgentResponse: "plugin" },
      check: "scripts/check.mjs",
      adapter: null
    }
  },
  // The three hosts below load a JS shim that spawns scripts/run-plugin.sh for each handler.
  //   adapter.registrations  each handler the shim registers, and the engine subcommand it starts
  //   adapter.turn           the handlers the host fires for one turn, in order
  //   adapter.edit           the handler that reports an edited file
  //   adapter.recall         each sequence of handlers the host fires to recall
  //   adapter.config         whether the shim reads credentials from the host's plugin config
  deepseek: {
    name: "DeepSeek Harness",
    source: "deepseek-plugin",
    envPrefix: "HYDRA_DEEPSEEK",
    setupAgent: "generic",
    hookLimit: null,
    commandLimit: { bytes: 64000 },
    suite: {
      hooks: { file: "index.js", style: "adapter", async: [] },
      // index.js sets CLAUDE_PLUGIN_ROOT for the engine itself; the host sets no plugin variable.
      env: { root: [], data: [] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check-runner.mjs",
      adapter: {
        kind: "deepseek",
        file: "index.js",
        config: true,
        registrations: {
          "agent/created": "session-sync-hook",
          "agent/pre-step": "user-prompt-submit",
          "tools/post-execute": "post-tool-use",
          "session/event": "stop"
        },
        turn: ["agent/created", "agent/pre-step", "tools/post-execute", "session/event"],
        edit: "tools/post-execute",
        recall: [["agent/pre-step"]]
      }
    }
  },
  openclaw: {
    name: "OpenClaw",
    source: "openclaw-plugin",
    envPrefix: "HYDRA_OPENCLAW",
    setupAgent: "generic",
    hookLimit: null,
    commandLimit: null,
    suite: {
      hooks: { file: "index.js", style: "adapter", async: [] },
      env: { root: [], data: [] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check-runner.mjs",
      adapter: {
        kind: "openclaw",
        file: "index.js",
        config: true,
        registrations: {
          before_prompt_build: "user-prompt-submit",
          after_tool_call: "post-tool-use",
          agent_end: "stop",
          session_start: "session-sync-hook",
          gateway_stop: null
        },
        turn: ["session_start", "before_prompt_build", "after_tool_call", "agent_end"],
        edit: "after_tool_call",
        recall: [["before_prompt_build"]]
      }
    }
  },
  opencode: {
    name: "OpenCode",
    source: "opencode-plugin",
    envPrefix: "",
    setupAgent: "generic",
    hookLimit: null,
    commandLimit: { bytes: 51200 },
    suite: {
      hooks: { file: ".opencode/plugins/hydradb.js", style: "adapter", async: [] },
      env: { root: [], data: [] },
      output: "nested",
      commands: "node",
      payloads: "claude",
      hookCwd: {},
      check: "scripts/check-runner.mjs",
      adapter: {
        kind: "opencode",
        file: ".opencode/plugins/hydradb.js",
        config: false,
        registrations: {
          "tool:hydradb_recall": "user-prompt-submit",
          "event:file.edited": "post-tool-use",
          "event:message.part.updated": null,
          "event:session.idle": "stop",
          "chat.message": "user-prompt-submit",
          "experimental.chat.system.transform": null
        },
        turn: ["chat.message", "experimental.chat.system.transform", "event:file.edited", "event:message.part.updated", "event:session.idle"],
        edit: "event:file.edited",
        recall: [["chat.message", "experimental.chat.system.transform"], ["tool:hydradb_recall"]]
      }
    }
  }
};

const ENGINE_FILES = [
  "scripts/plugin.mjs",
  "scripts/lib/config.mjs",
  "scripts/lib/context-format.mjs",
  "scripts/lib/engine-runner.mjs",
  "scripts/lib/hydra-client.mjs",
  "scripts/lib/hydra/index.mjs",
  "scripts/lib/sanitize.mjs",
  "scripts/lib/state.mjs",
  "scripts/lib/workspace-sync.mjs"
];
// The engine's own regression tests, taken by every fork and run by its check command.
const TEST_FILES = ["tests/engine.test.mjs", "tests/recall.test.mjs"];
// Claude Code's unit checks, taken only by a fork that already runs them.
const CHECK_FILES = [
  "conformance/README.md",
  "conformance/runner.mjs",
  "conformance/tests.mjs",
  "conformance/vectors.json",
  "conformance/golden/doctor.shape.json",
  "conformance/golden/last-recall.shape.json",
  "conformance/golden/query.shape.json"
];
const SUITE_FILES = [
  "e2e/README.md",
  "e2e/fixtures/api-responses.json",
  "e2e/lib/accepted.mjs",
  "e2e/lib/api.mjs",
  "e2e/lib/known.mjs",
  "e2e/lib/results.mjs",
  "e2e/lib/sandbox.mjs",
  "e2e/lib/surface.mjs",
  "e2e/live.test.mjs",
  "e2e/record.mjs",
  "e2e/simulated.test.mjs",
  "e2e/simulator.mjs"
];
const STEPS = ["engine", "label", "suite", "all"];

function parseArgs(argv) {
  const args = { step: "all" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (!["cc", "fork", "host", "step"].includes(key) || argv[i + 1] === undefined) {
      throw new Error(`usage: sync-fork.mjs --cc <dir> --fork <dir> --host <${Object.keys(HOSTS).join("|")}> [--step ${STEPS.join("|")}]`);
    }
    args[key] = argv[i + 1];
  }
  if (!args.cc || !args.fork || !HOSTS[args.host] || !STEPS.includes(args.step)) {
    throw new Error(`usage: sync-fork.mjs --cc <dir> --fork <dir> --host <${Object.keys(HOSTS).join("|")}> [--step ${STEPS.join("|")}]`);
  }
  return { ...args, cc: path.resolve(args.cc), fork: path.resolve(args.fork) };
}

// ---- the edit table at the bottom of this file ------------------------------------------

/**
 * Parse the `//@` blocks below into { edits: { group: { file: [{why, find, replace, all}] } }, templates }.
 * A block's lines are `//| <text>`; `//|` alone is an empty line.
 */
function parseTable(source) {
  const edits = {};
  const templates = {};
  let current = null;
  let section = null;
  for (const line of source.split("\n")) {
    const directive = /^\/\/@ (\S+)(?: (.*))?$/.exec(line);
    if (directive) {
      const [, word, rest = ""] = directive;
      if (word === "edit" || word === "template") {
        const [group, file, flag] = rest.split(" ");
        current = word === "edit" ? { group, file, all: flag === "all", why: [], find: [], replace: [] } : { file: group, body: [] };
        section = word === "edit" ? null : "body";
        if (word === "template") templates[current.file] = current;
      } else if (word === "find" || word === "replace") {
        section = word;
      } else if (word === "end") {
        if (current?.group) {
          ((edits[current.group] ||= {})[current.file] ||= []).push({
            why: current.why.join(" "),
            find: current.find.join("\n"),
            replace: current.replace.join("\n"),
            all: current.all
          });
        }
        current = null;
        section = null;
      }
      continue;
    }
    if (!current) continue;
    const why = /^\/\/# ?(.*)$/.exec(line);
    if (why && !section) {
      current.why.push(why[1]);
      continue;
    }
    const data = /^\/\/\|(?: (.*))?$/.exec(line);
    if (data && section) current[section].push(data[1] ?? "");
  }
  for (const template of Object.values(templates)) template.body = template.body.join("\n") + "\n";
  return { edits, templates };
}

/** Fill `{{key}}` from `values`; an unknown key stops the run. */
function fill(text, values) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`no value for {{${key}}}`);
    return values[key];
  });
}

/**
 * Apply edits in order. An edit whose text is already there is skipped (a fork file this script
 * already edited, or Claude Code taking the change itself); an edit whose `find` text is absent
 * stops the run.
 */
function applyEdits(file, text, edits, values) {
  for (const edit of edits) {
    const find = fill(edit.find, values);
    const replace = fill(edit.replace, values);
    // Applied already: its text is there, and either its anchor is gone or the edit only adds
    // around the anchor (an edit that deletes part of its anchor still has work to do).
    if (replace && !edit.all && text.includes(replace) && (!text.includes(find) || replace.includes(find))) continue;
    const count = text.split(find).length - 1;
    if (count === 0 || (count > 1 && !edit.all)) {
      throw new Error(`${file}: expected the text of edit "${edit.why || find.split("\n")[0]}" once, found it ${count} times`);
    }
    text = text.split(find).join(replace);
  }
  return text;
}

// ---- files ------------------------------------------------------------------------------

const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");
const exists = (root, file) => fs.existsSync(path.join(root, file));

// Recorded API answers stay as the API sent them; the vendored SDK is never rewritten.
const VERBATIM = new Set(["e2e/fixtures/api-responses.json"]);

function write(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  // These repos keep no em dashes in their own text.
  fs.writeFileSync(path.join(root, file), VERBATIM.has(file) ? text : text.replace(/\u2014/g, "-"), "utf8");
}

function remove(root, file) {
  fs.rmSync(path.join(root, file), { force: true });
}

/**
 * package.json text with the engine's regression tests in its check command, and, when the
 * package publishes its other tests, in its `files` too, so the check also runs from the package.
 */
function withEngineTests(text) {
  const pkg = JSON.parse(text);
  let changed = false;
  const command = pkg.scripts?.check;
  const notRun = TEST_FILES.filter((file) => command && !command.includes(file));
  if (notRun.length) {
    pkg.scripts.check = `${command} && ${notRun.map((file) => `node --test ${file}`).join(" && ")}`;
    changed = true;
  }
  if (Array.isArray(pkg.files) && pkg.files.some((entry) => entry.startsWith("tests/"))) {
    const notShipped = TEST_FILES.filter((file) => !pkg.files.includes(file));
    if (notShipped.length) {
      const at = pkg.files.findLastIndex((entry) => entry.startsWith("tests/")) + 1;
      pkg.files.splice(at, 0, ...notShipped);
      changed = true;
    }
  }
  return changed ? `${JSON.stringify(pkg, null, 2)}\n` : text;
}

/** The fork's package.json with the e2e scripts, and the simulated tier in its check command. */
function packageJson(fork, host) {
  const pkg = JSON.parse(read(fork, "package.json"));
  const scripts = {};
  for (const [name, command] of Object.entries(pkg.scripts || {})) {
    if (name === "test:e2e" || name === "e2e:record") continue;
    scripts[name] = command;
    if (name === "check") {
      if (host.suite.check !== "scripts/check.mjs" && !command.includes("e2e/simulated.test.mjs")) {
        scripts.check = `${command} && node --test e2e/simulated.test.mjs`;
      }
      scripts["test:e2e"] = "node --test e2e/live.test.mjs";
      scripts["e2e:record"] = "node e2e/record.mjs";
    }
  }
  return `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`;
}

// ---- steps ------------------------------------------------------------------------------

function sync({ cc, fork, host: hostId, step }) {
  const host = HOSTS[hostId];
  const level = STEPS.indexOf(step);
  const withLabel = level >= STEPS.indexOf("label");
  const withSuite = level >= STEPS.indexOf("suite");
  const { edits, templates } = parseTable(fs.readFileSync(fileURLToPath(import.meta.url), "utf8"));
  const values = {
    id: hostId,
    name: host.name,
    source: host.source,
    envPrefix: host.envPrefix,
    setupAgent: host.setupAgent,
    hookLimit: JSON.stringify(host.hookLimit),
    commandLimit: JSON.stringify(host.commandLimit),
    inlineHome: host.inlineHome,
    hooksFile: host.suite.hooks.file,
    hooksStyle: host.suite.hooks.style,
    hooksAsync: JSON.stringify(host.suite.hooks.async || []),
    rootEnv: JSON.stringify(host.suite.env.root),
    dataEnv: JSON.stringify(host.suite.env.data),
    dataEnvProse: host.suite.env.data.length ? `\`${host.suite.env.data[0]}\`` : "plugin data directory",
    output: host.suite.output,
    commands: host.suite.commands,
    payloads: host.suite.payloads,
    hookCwd: JSON.stringify(host.suite.hookCwd),
    check: host.suite.check,
    adapter: JSON.stringify(host.suite.adapter),
    known: JSON.stringify(host.suite.known || {})
  };
  const groups = (...names) => (file) => names.flatMap((name) => edits[name]?.[file] || []);
  const engineEdits = groups("shared", `engine:${hostId}`, ...(withLabel ? ["label", `label:${hostId}`] : []));

  // a. engine
  write(fork, "scripts/lib/host.mjs", applyEdits("scripts/lib/host.mjs", fill(templates["scripts/lib/host.mjs"].body, values), engineEdits("scripts/lib/host.mjs"), values));
  for (const file of ENGINE_FILES) {
    if (hostId === "openclaw" && ["scripts/lib/engine-runner.mjs", "scripts/lib/sanitize.mjs"].includes(file)) continue;
    write(fork, file, applyEdits(file, read(cc, file), engineEdits(file), values));
  }
  for (const file of TEST_FILES) write(fork, file, applyEdits(file, read(cc, file), engineEdits(file), values));
  write(fork, "package.json", withEngineTests(read(fork, "package.json")));
  if (exists(fork, "conformance/runner.mjs")) {
    for (const file of CHECK_FILES) write(fork, file, read(cc, file));
    const manifests = /const jsonFiles = \[\n((?: {2}"[^"]+",\n)+?)( {2}"hooks\/hooks\.json",)/;
    let check = read(cc, "scripts/check.mjs");
    if (!manifests.test(check)) throw new Error("scripts/check.mjs: the manifest list changed shape");
    check = check.replace(manifests, (_, _old, rest) => `const jsonFiles = [\n${host.manifests.map((file) => `  "${file}",\n`).join("")}${rest}`);
    const checkEdits = groups("check", `check:${hostId}`, ...(withSuite ? [] : ["check-without-suite"]));
    write(fork, "scripts/check.mjs", applyEdits("scripts/check.mjs", check, checkEdits("scripts/check.mjs"), values));
  }
  if (exists(fork, "CONTRACT.md")) write(fork, "CONTRACT.md", read(cc, "CONTRACT.md"));
  const openapi = "tests/openapi-query.test.mjs";
  if (exists(fork, openapi)) write(fork, openapi, applyEdits(openapi, read(fork, openapi), groups("openapi")(openapi), values));
  remove(fork, "QUERY-SDK-BLOCKER.md");
  // Fixes to a fork's own files, which Claude Code does not have.
  for (const [file, forkEdits] of Object.entries(edits[`fork:${hostId}`] || {})) {
    write(fork, file, applyEdits(file, read(fork, file), forkEdits, values));
  }

  // c. suite
  if (withSuite) {
    write(fork, "e2e/lib/host.mjs", fill(templates["e2e/lib/host.mjs"].body, values));
    if (hostId !== "openclaw") write(fork, "e2e/lib/adapter-driver.mjs", templates["e2e/lib/adapter-driver.mjs"].body);
    const suiteEdits = groups("suite", `suite:${hostId}`);
    for (const file of SUITE_FILES) write(fork, file, applyEdits(file, read(cc, file), suiteEdits(file), values));
    write(fork, "package.json", packageJson(fork, host));
  }
  if (step === "all") write(fork, ".github/workflows/e2e.yml", read(cc, ".github/workflows/e2e.yml"));
}

const args = parseArgs(process.argv.slice(2));
if (args.host === "openclaw") {
  process.stderr.write("openclaw: use a scratch checkout. Shared sync does not preserve OpenClaw's pending-ingestion commands, session parts, or setup flow.\n");
}
sync(args);
process.stdout.write(`${args.host}: synced ${args.step} into ${args.fork} from ${args.cc} at ${execFileSync("git", ["-C", args.cc, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()}\n`);

// ---- the edit table ---------------------------------------------------------------------
//
// `//@ edit <group> <file> [all]`, an optional `//# reason`, then `//@ find`, `//@ replace` and
// `//@ end`, each line of text prefixed `//| `. `all` replaces every occurrence. `{{key}}` is
// filled from the host. `//@ template <file>` ... `//@ end` is a whole generated file.
//
// Groups: shared and engine:<host> (fork additions to the engine), label and label:<host> (stored labels
// and the setup text), check and
// check:<host> (Claude Code's scripts/check.mjs in the fork), check-without-suite, openapi (the
// fork's own tests/openapi-query.test.mjs), fork:<host> (fixes to a fork's own files), suite and
// suite:<host> (Claude Code's e2e/).

//@ template scripts/lib/host.mjs
//| // The host this copy of the HydraDB engine runs under. Every other file in scripts/ is the
//| // same in each HydraDB coding-agent plugin; this one is what differs between them.
//| export const HOST = Object.freeze({
//|   // The legacy environment prefix this host's users set (CONTRACT §1), read after HYDRADB_*.
//|   // Empty when the host has none.
//|   envPrefix: "{{envPrefix}}",
//|   // The longest text of a hook and of a command that the host passes to the model whole, in
//|   // `characters` or `bytes`; null when no host limit is applied.
//|   hookLimit: {{hookLimit}},
//|   commandLimit: {{commandLimit}},
//|   // The folder beside the transcript where the host keeps the long outputs of a session.
//|   sessionOutputs: ""
//| });
//@ end

//@ edit label scripts/lib/host.mjs
//@ find
//| export const HOST = Object.freeze({
//|   // The legacy
//@ replace
//| export const HOST = Object.freeze({
//|   // The host's name in what the plugin stores: memory titles and the session transcript heading.
//|   name: "{{name}}",
//|   // The `source` stamped on synced workspace files. Nothing reads it back: sync and delete
//|   // match files by their `claude-file:` ids, which stay the same on every host.
//|   source: "{{source}}",
//|   // The legacy
//@ end

//@ edit shared scripts/lib/hydra/index.mjs
//# Table records and chunk metadata are user maps: keys that differ only by case must survive.
//@ find
//| export function snakeCaseKeys(value) {
//|   if (Array.isArray(value)) {
//|     return value.map((entry) => snakeCaseKeys(entry));
//|   }
//|   if (value && typeof value === "object") {
//|     return Object.fromEntries(
//|       Object.entries(value).map(([key, entry]) => [
//|         key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
//|         snakeCaseKeys(entry)
//|       ])
//|     );
//|   }
//@ replace
//| export function snakeCaseKeys(value, isTabular = false) {
//|   if (Array.isArray(value)) {
//|     return value.map((entry) => snakeCaseKeys(entry, isTabular));
//|   }
//|   if (value && typeof value === "object") {
//|     return Object.fromEntries(
//|       Object.entries(value).map(([key, entry]) => [
//|         key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
//|         // Metadata is an opaque user map, not an SDK model; its keys can
//|         // differ only by casing and must not be normalized recursively.
//|         key === "chunkMetadata" || key === "chunk_metadata" || (isTabular && key === "records")
//|           ? entry
//|           : snakeCaseKeys(entry, key === "tabularData" || key === "tabular_data")
//|       ])
//|     );
//|   }
//@ end

//@ edit shared scripts/lib/hydra-client.mjs
//# Graph nodes keep the database, collection and source they came from.
//@ find
//|   return {
//|     name: trimText(redactSecrets(node.name || node.label || node.id || ""), 120)
//|   };
//@ replace
//|   return {
//|     name: trimText(redactSecrets(node.name || node.label || node.id || ""), 120),
//|     ...Object.fromEntries(["database", "collection", "source_id", "read_status"]
//|       .filter((key) => node[key] != null).map((key) => [key, redactStructured(node[key])]))
//|   };
//@ end

//@ edit shared scripts/lib/hydra-client.mjs
//# Graph relations keep the database, collection and source they came from.
//@ find
//|       80
//|     ),
//|     context: trimText(redactSecrets(relation.context || relation.description || ""), 180),
//@ replace
//|       80
//|     ),
//|     ...Object.fromEntries(["database", "collection", "source_id", "read_status"]
//|       .filter((key) => relation[key] != null).map((key) => [key, redactStructured(relation[key])])),
//|     context: trimText(redactSecrets(relation.context || relation.description || ""), 180),
//@ end

//@ edit shared scripts/lib/hydra-client.mjs
//# The API scores chunks as relevancy_score; without it every score reads undefined.
//@ find
//|     score:
//|       typeof chunk?.score === "number"
//|         ? chunk.score
//|         : typeof chunk?.relevance_score === "number"
//|           ? chunk.relevance_score
//|           : undefined,
//|     sourceId,
//|     chunkUuid: trimText(redactSecrets(extractChunkUuid(chunk)), 120),
//@ replace
//|     score:
//|       typeof chunk?.relevancy_score === "number"
//|         ? chunk.relevancy_score
//|         : typeof chunk?.score === "number"
//|           ? chunk.score
//|           : typeof chunk?.relevance_score === "number"
//|             ? chunk.relevance_score
//|             : undefined,
//|     sourceId,
//|     chunkUuid: trimText(redactSecrets(extractChunkUuid(chunk)), 120),
//|     ...(chunk?.chunk_metadata != null ? { chunkMetadata: redactStructured(chunk.chunk_metadata) } : {}),
//@ end

//@ edit shared scripts/lib/hydra-client.mjs
//# A table answer and temporal facts reach the agent with the chunks.
//@ find
//|   return {
//|     chunks,
//|     ...(response?.warnings?.length ? { warnings: redactStructured(response.warnings) } : {}),
//@ replace
//|   return {
//|     chunks,
//|     ...(response?.tabular_data != null ? { tabularData: redactStructured(response.tabular_data) } : {}),
//|     ...(response?.temporal_facts != null ? { temporalFacts: redactStructured(response.temporal_facts) } : {}),
//|     ...(response?.warnings?.length ? { warnings: redactStructured(response.warnings) } : {}),
//@ end

//@ edit shared scripts/lib/context-format.mjs
//# Keep fallback table data when the server prompt does not already render it.
//@ find
//|   if (usesServerPrompt(result)) {
//|     lines.push(`=== ${label} CONTEXT ===`, result.llmPrompt);
//@ replace
//|   const prompt = usesServerPrompt(result) ? result.llmPrompt : "";
//|   const tableStart = prompt.split(PARTS)[0];
//|   const hasTable = /^\|.+\|\n\|[ :|-]+\|$/m.test(tableStart) || /^## Table query\n\n(?:Counts and lists of the collection[^\n]*\n\n)?\|.+\|\n\|[ :|-]+\|$/m.test(prompt);
//|   if (result.tabularData != null && !hasTable) {
//|     const rendered = JSON.stringify(result.tabularData);
//|     lines.push(`=== ${label} TABLE DATA ===`, truncateMarked(rendered, 700, () => "[additional data omitted]"), "");
//|   }
//|
//|   if (prompt) {
//|     lines.push(`=== ${label} CONTEXT ===`, prompt);
//@ end

//@ edit shared scripts/lib/context-format.mjs
//# An answer that is only a table still gets a section.
//@ find
//|       result?.graphContext?.queryPathsDetailed?.length ||
//|       result?.warnings?.length
//@ replace
//|       result?.graphContext?.queryPathsDetailed?.length ||
//|       result?.tabularData != null ||
//|       result?.warnings?.length
//@ end

//@ edit engine:openclaw scripts/lib/context-format.mjs
//# OpenClaw passes back only the history it will include with this request.
//@ find
//| const RESULT = new RegExp(`^${RESULT_START}`);
//@ replace
//| const RESULT = new RegExp(`^${RESULT_START}`);
//| const BLOCK_PARTS = new RegExp(`^(?=${RESULT_START}|${SECTION_START}|=== (?:MEMORY|KNOWLEDGE) |</hydradb-context>)`, "m");
//| const FACTS = /^## (?:Related|Temporal) facts\n/;
//| const RESULTS_ONLY = /^## (?:Results\n\n.*|Sources\n\n.*\n\n(?:\d+\. \*\*.*(?:\n|$))+)$/;
//|
//| const sameResult = (part) =>
//|   part
//|     .replace(/^### R?\d+\. /, "")
//|     .replace(/\*\*Relevance:\*\* [\d.]+/, "")
//|     .replace(/\*\*Last updated:\*\* \S+/, "")
//|     .replace(/^turn_count: \d+$/m, "")
//|     .replace(/\n---\s*$/, "")
//|     .trim();
//|
//| const sameFact = (fact) =>
//|   fact.replace(/^- \[P\d+\] /, "- ").replace(/ \(relevance [\d.]+\)/, "").replace(/(?: ?\[R?\d+\])+$/m, "").trim();
//|
//| const splitFacts = (section) => section.split(/^(?=- )/m);
//| const LEFT_OUT_NOTE = "Results and facts that are in an earlier hydradb-context block of this conversation are left out here.";
//|
//| function onlyNew(result, earlierContext) {
//|   const earlier = new Set(
//|     earlierContext.split(BLOCK_PARTS).flatMap((part) => (FACTS.test(part) ? splitFacts(part).map(sameFact) : RESULT.test(part) ? [sameResult(part)] : []))
//|   );
//|   let hasNew = false;
//|   let leftOut = false;
//|   const parts = result.llmPrompt.split(PARTS).map((part) => {
//|     if (RESULT.test(part)) {
//|       const isNew = !earlier.has(sameResult(part));
//|       hasNew ||= isNew;
//|       leftOut ||= !isNew;
//|       return isNew ? part : "";
//|     }
//|     if (FACTS.test(part)) {
//|       const [heading, ...facts] = splitFacts(part);
//|       const newFacts = facts.filter((fact) => !earlier.has(sameFact(fact)));
//|       hasNew ||= newFacts.length > 0;
//|       leftOut ||= newFacts.length < facts.length;
//|       return newFacts.length ? heading + newFacts.join("") : "";
//|     }
//|     hasNew ||= part.startsWith("## ") ? !RESULTS_ONLY.test(part.trim()) : /^(?:## |\|)/m.test(part);
//|     return part;
//|   });
//|   if (!hasNew) return { warnings: result.warnings, tabularData: result.tabularData };
//|   return leftOut ? { ...result, llmPrompt: `${LEFT_OUT_NOTE}\n${parts.join("")}` } : result;
//| }
//@ end

//@ edit engine:openclaw scripts/lib/context-format.mjs
//@ find
//| export function buildHydraContextBlock({ query, memory, knowledge, errors, maxContextChars, hostLimit, restPath }) {
//|   const sections = [["MEMORY", memory], ["KNOWLEDGE", knowledge]]
//@ replace
//| export function buildHydraContextBlock({ query, memory, knowledge, errors, maxContextChars, hostLimit, restPath, earlierContext }) {
//|   if (earlierContext) {
//|     if (usesServerPrompt(memory)) memory = onlyNew(memory, earlierContext);
//|     if (usesServerPrompt(knowledge)) knowledge = onlyNew(knowledge, earlierContext);
//|   }
//|   const sections = [["MEMORY", memory], ["KNOWLEDGE", knowledge]]
//@ end

//@ edit engine:openclaw scripts/plugin.mjs
//@ find
//|       errors: recall.errors,
//|       maxContextChars: configResult.config.maxContextChars
//@ replace
//|       errors: recall.errors,
//|       maxContextChars: configResult.config.maxContextChars,
//|       earlierContext: input.earlier_context
//@ end

//@ edit engine:openclaw scripts/lib/context-format.mjs
//# OpenClaw has no host cap; its existing user cap fills remaining room with a preview.
//@ find
//| function fitResults(sections, fits, restPath) {
//@ replace
//| function fitResults(sections, fits, restPath, allowPreview) {
//@ end

//@ edit engine:openclaw scripts/lib/context-format.mjs
//@ find
//|     ? fitResults(sections, fits, escapeContextTag(restPath || ""))
//@ replace
//|     ? fitResults(sections, fits, escapeContextTag(restPath || ""), !hostLimit)
//@ end

//@ edit engine:openclaw scripts/lib/context-format.mjs
//@ find
//|   const best = byRank.find((part) => part.isResult) || byRank[0];
//|   if (!best.isWhole && !results.some((part) => part.isWhole)) {
//@ replace
//|   const best = byRank.find((part) => part.isResult && !part.isWhole) || (results.length ? null : byRank.find((part) => !part.isWhole));
//|   if (best && (allowPreview || !results.some((part) => part.isWhole))) {
//@ end

//@ edit suite:openclaw e2e/lib/sandbox.mjs
//@ find
//| export async function runAdapter(sandbox, steps, { config = {}, env = {}, timeoutMs = 180000 } = {}) {
//@ replace
//| export async function runAdapter(sandbox, steps, { config = {}, env = {}, timeoutMs = 180000, host } = {}) {
//@ end

//@ edit suite:openclaw e2e/lib/sandbox.mjs
//@ find
//|   const plan = { kind: HOST.adapter.kind, root: PLUGIN_ROOT, file: HOST.adapter.file, config, steps };
//@ replace
//|   const plan = { kind: HOST.adapter.kind, root: PLUGIN_ROOT, file: HOST.adapter.file, config, host, steps };
//@ end

//@ edit suite:openclaw e2e/lib/sandbox.mjs
//@ find
//|     async cleanup() {
//|       await fs.rm(base, { recursive: true, force: true });
//@ replace
//|     async cleanup() {
//|       await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
//@ end

//@ edit shared scripts/lib/sanitize.mjs
//# Recall can append graph text after a stored envelope; JSON.parse of the whole string then
//# throws and the raw envelope leaks into the context. Decode the leading object only.
//@ find
//|   let parsed;
//|   try {
//|     parsed = JSON.parse(trimmed);
//|   } catch {
//@ replace
//|   // Recall may append graph enrichment after the envelope ("\n\nExtra context:
//|   // ..."), so decode only the leading JSON object (string-aware brace scan)
//|   // rather than JSON.parse-ing the whole string, which throws on the trailing
//|   // text and leaks the raw envelope. The enrichment is kept, the scaffolding dropped.
//|   let depth = 0;
//|   let inStr = false;
//|   let escaped = false;
//|   let end = -1;
//|   for (let i = 0; i < trimmed.length; i++) {
//|     const ch = trimmed[i];
//|     if (inStr) {
//|       if (escaped) escaped = false;
//|       else if (ch === "\\") escaped = true;
//|       else if (ch === '"') inStr = false;
//|       continue;
//|     }
//|     if (ch === '"') inStr = true;
//|     else if (ch === "{") depth++;
//|     else if (ch === "}" && --depth === 0) {
//|       end = i + 1;
//|       break;
//|     }
//|   }
//|   if (end === -1) {
//|     return text;
//|   }
//|
//|   let parsed;
//|   try {
//|     parsed = JSON.parse(trimmed.slice(0, end));
//|   } catch {
//@ end

//@ edit shared scripts/lib/sanitize.mjs
//# The graph text after the envelope is kept after the unwrapped prose.
//@ find
//|   const candidates = [parsed.content, parsed.content?.text, parsed.content?.markdown];
//|   for (const candidate of candidates) {
//|     if (typeof candidate === "string" && candidate.trim()) {
//|       return candidate;
//|     }
//@ replace
//|   const trailing = trimmed.slice(end).trim();
//|   const candidates = [parsed.content, parsed.content?.text, parsed.content?.markdown];
//|   for (const candidate of candidates) {
//|     if (typeof candidate === "string" && candidate.trim()) {
//|       return trailing ? `${candidate}\n\n${trailing}` : candidate;
//|     }
//@ end

//@ edit shared scripts/lib/config.mjs
//# The legacy environment prefix comes from the host file.
//@ find
//| import path from "node:path";
//|
//@ replace
//| import path from "node:path";
//|
//| import { HOST } from "./host.mjs";
//|
//@ end

//@ edit shared scripts/lib/config.mjs
//# DeepSeek and OpenClaw users set HYDRA_DEEPSEEK_* and HYDRA_OPENCLAW_*; the others set none.
//@ find
//| // Per-client scoping (CONTRACT §1): a client reads the canonical name plus ONLY
//| // the legacy prefix(es) it itself historically shipped. This plugin ships
//| // `HYDRADB_*` and reads the `HYDRA_DB_*` spellings; it must NOT read another
//| // client's prefix, so `HYDRA_OPENCLAW_*` is deliberately absent here.
//| const ENV_ALIASES = {
//|   apiKey: { canonical: "HYDRADB_API_KEY", deprecated: ["HYDRA_DB_API_KEY"] },
//|   tenantId: {
//|     canonical: "HYDRADB_DATABASE",
//|     deprecated: ["HYDRADB_TENANT_ID", "HYDRA_DB_TENANT_ID"]
//|   },
//|   subTenantId: {
//|     canonical: "HYDRADB_COLLECTION",
//|     deprecated: ["HYDRADB_SUB_TENANT_ID", "HYDRA_DB_SUB_TENANT_ID"]
//|   },
//@ replace
//| // Per-client scoping (CONTRACT §1): a client reads the canonical name plus ONLY
//| // the legacy prefix(es) it itself historically shipped: the shared `HYDRA_DB_*`
//| // spellings and the prefix the contract assigns to its host (HOST.envPrefix). It
//| // must NOT read another client's prefix.
//| const hostEnv = (suffix) => (HOST.envPrefix ? [`${HOST.envPrefix}_${suffix}`] : []);
//| const ENV_ALIASES = {
//|   apiKey: { canonical: "HYDRADB_API_KEY", deprecated: [...hostEnv("API_KEY"), "HYDRA_DB_API_KEY"] },
//|   tenantId: {
//|     canonical: "HYDRADB_DATABASE",
//|     deprecated: ["HYDRADB_TENANT_ID", ...hostEnv("TENANT_ID"), "HYDRA_DB_TENANT_ID"]
//|   },
//|   subTenantId: {
//|     canonical: "HYDRADB_COLLECTION",
//|     deprecated: ["HYDRADB_SUB_TENANT_ID", ...hostEnv("SUB_TENANT_ID"), "HYDRA_DB_SUB_TENANT_ID"]
//|   },
//@ end

//@ edit shared scripts/plugin.mjs
//# Each host keeps inline plugin data under its own home folder and manifest layout.
//@ find
//| async function inferInlinePluginDataDir() {
//|   const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
//|   if (!pluginRoot) {
//|     return "";
//|   }
//|
//|   try {
//|     const manifestPath = path.join(pluginRoot, ".claude-plugin", "plugin.json");
//|     const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
//|     const pluginName =
//|       manifest && typeof manifest.name === "string" && manifest.name.trim()
//|         ? manifest.name.trim()
//|         : "";
//|     if (!pluginName) {
//|       return "";
//|     }
//|
//|     const dataDir = path.join(os.homedir(), ".claude", "plugins", "data", `${pluginName}-inline`);
//|     return (await pathExists(dataDir)) ? dataDir : "";
//|   } catch {
//|     return "";
//|   }
//| }
//@ replace
//| // Host-aware inline data dir. Each host lays the manifest out differently and
//| // keeps inline data under its own home dir; try every known layout so the same
//| // engine works on Claude Code, Codex, and Cursor.
//| const INLINE_MANIFEST_LAYOUTS = [
//|   { manifest: [".claude-plugin", "plugin.json"], home: ".claude" },
//|   { manifest: ["plugin.json"], home: ".codex" },
//|   { manifest: [".codex-plugin", "plugin.json"], home: ".codex" },
//|   { manifest: [".cursor-plugin", "plugin.json"], home: ".cursor" }
//| ];
//|
//| async function inferInlinePluginDataDir() {
//|   const pluginRoot =
//|     process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || process.env.CURSOR_PLUGIN_ROOT;
//|   if (!pluginRoot) {
//|     return "";
//|   }
//|
//|   for (const layout of INLINE_MANIFEST_LAYOUTS) {
//|     try {
//|       const manifestPath = path.join(pluginRoot, ...layout.manifest);
//|       const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
//|       const pluginName =
//|         manifest && typeof manifest.name === "string" && manifest.name.trim()
//|           ? manifest.name.trim()
//|           : "";
//|       if (!pluginName) {
//|         continue;
//|       }
//|
//|       const dataDir = path.join(os.homedir(), layout.home, "plugins", "data", `${pluginName}-inline`);
//|       if (await pathExists(dataDir)) {
//|         return dataDir;
//|       }
//|     } catch {
//|       // try the next layout
//|     }
//|   }
//|
//|   return "";
//| }
//@ end

//@ edit shared scripts/plugin.mjs
//# Cursor's runner sets HYDRADB_HOOK_FORMAT=cursor; Cursor reads a flat additional_context.
//@ find
//| function emitHookContext(hookEventName, additionalContext) {
//|   emitJson({
//@ replace
//| function emitHookContext(hookEventName, additionalContext) {
//|   // Cursor reads a flat { additional_context } field; Claude/Codex read the
//|   // nested hookSpecificOutput shape. Only sessionStart/postToolUse can inject on
//|   // Cursor, so any other event emits nothing there.
//|   if (process.env.HYDRADB_HOOK_FORMAT === "cursor") {
//|     if (additionalContext) {
//|       emitJson({ additional_context: additionalContext });
//|     }
//|     return;
//|   }
//|
//|   emitJson({
//@ end

//@ edit label scripts/lib/config.mjs
//# The setup tool writes this plugin's config file for every host but Claude Code with --plugin.
//@ find
//| // The setup choice shown when no API key is set: hosted first, then local. Plain lines with exact
//| // commands, so an agent can finish setup without the docs. The HydraDB CLI and MCP server print
//| // the same two options. `init --agent claude-code --claimable` writes the key and database to
//| // .hydradb-plugin.local.json, which loadConfig reads, and adds the hydradb MCP server to .mcp.json.
//| export function noApiKeyMessage() {
//|   return [
//|     "No API key configured. Choose one option:",
//|     "1. Hosted HydraDB (recommended):",
//|     "   No account: npx -y @hydradb/setup@latest init -y --agent claude-code --claimable --email <address>",
//|     "   Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days.",
//|     "   With an account: get an API key at https://dashboard.hydradb.com/keys",
//|     `   Then restart Claude Code. No account: setup writes ${PROJECT_CONFIG_FILES[1]}, which this plugin reads. With a key: set HYDRADB_API_KEY and HYDRADB_DATABASE, or add ${PROJECT_CONFIG_FILES[0]} to the workspace.`,
//|
//@ replace
//| // The setup choice shown when no API key is set: hosted first, then local. Plain lines with exact
//| // commands, so an agent can finish setup without the docs. The HydraDB CLI and MCP server print
//| // the same two options. With --plugin, the setup tool writes the key and database to
//| // .hydradb-plugin.local.json, the file this plugin reads, so no manual copy step is needed.
//| export function noApiKeyMessage() {
//|   return [
//|     "No API key configured. Choose one option:",
//|     "1. Hosted HydraDB (recommended):",
//|     `   No account: npx -y @hydradb/setup@latest init -y --agent ${HOST.setupAgent} --claimable --plugin --email <address>`,
//|     "   Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days.",
//|     `   With an account: npx -y @hydradb/setup@latest init --agent ${HOST.setupAgent} --account --plugin`,
//|
//@ end

//@ edit label scripts/lib/hydra/index.mjs
//@ find
//| `hydradb-claude-code/${version}`
//@ replace
//| `hydradb-{{source}}/${version}`
//@ end

//@ edit label scripts/lib/host.mjs
//@ find
//|
//|   // The legacy environment prefix
//@ replace
//|
//|   // The `--agent` id for `npx @hydradb/setup init`, printed in the no-API-key setup choice.
//|   // "generic" where the setup tool has no id for this host.
//|   setupAgent: "{{setupAgent}}",
//|   // The legacy environment prefix
//@ end

//@ edit label tests/engine.test.mjs
//@ find
//|   const result = await runHook("session-start", { cwd: tempDir("unset-ws"), env: { CLAUDE_PLUGIN_DATA: tempDir("unset-data") } });
//@ replace
//|   // A key without a database: the no-key path prints the setup choice instead (tested below).
//|   const result = await runHook("session-start", {
//|     cwd: tempDir("unset-ws"),
//|     env: { CLAUDE_PLUGIN_DATA: tempDir("unset-data"), HYDRADB_API_KEY: "test-key" }
//|   });
//@ end

//@ edit label tests/engine.test.mjs
//@ find
//|   "No account: npx -y @hydradb/setup@latest init -y --agent claude-code --claimable --email <address>",
//@ replace
//|   "No account: npx -y @hydradb/setup@latest init -y --agent {{setupAgent}} --claimable --plugin --email <address>",
//@ end

//@ edit label tests/engine.test.mjs
//@ find
//|   "With an account: get an API key at https://dashboard.hydradb.com/keys",
//|   "Then restart Claude Code. No account: setup writes .hydradb-plugin.local.json, which this plugin reads. With a key: set HYDRADB_API_KEY and HYDRADB_DATABASE, or add .hydradb-plugin.json to the workspace.",
//@ replace
//|   "With an account: npx -y @hydradb/setup@latest init --agent {{setupAgent}} --account --plugin",
//@ end

//@ edit label tests/engine.test.mjs
//@ find
//| test("the no-key choice names no later migration command", async () => {
//|   const { noApiKeyMessage } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "config.mjs")).href);
//|   assert.doesNotMatch(noApiKeyMessage(), /A later release/);
//| });
//@ replace
//| test("the key file that setup --plugin writes ({apiKey, tenantId}) configures the plugin", async () => {
//|   const cwd = tempDir("nokey-local-ws");
//|   fs.writeFileSync(
//|     path.join(cwd, ".hydradb-plugin.local.json"),
//|     JSON.stringify({ apiKey: "test-key", tenantId: "test-db" })
//|   );
//|   const start = await runHook("session-start", { cwd, env: { CLAUDE_PLUGIN_DATA: tempDir("nokey-local-data") } });
//|   const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext;
//|   assert.doesNotMatch(context, /not configured/);
//|   assert.match(context, /HydraDB is active/);
//| });
//@ end

//@ edit label tests/engine.test.mjs
//@ find
//| fill(`hydradb-claude-code/${version}`)
//@ replace
//| fill(`hydradb-{{source}}/${version}`)
//@ end

//@ edit label:opencode scripts/plugin.mjs
//# OpenCode never runs session-start, so its prompt hook gives the setup choice.
//@ find
//|       reason: client ? "auto-recall-disabled" : "not-configured"
//|     });
//|     return;
//@ replace
//|       reason: client ? "auto-recall-disabled" : "not-configured"
//|     });
//|     // OpenCode never runs session-start, so the prompt hook (chat and the hydradb_recall tool)
//|     // is where an agent with no API key learns how to set one up.
//|     if (!configResult.config.apiKey) {
//|       emitHookContext("UserPromptSubmit", `<hydradb-status>\n${noApiKeyMessage()}\n</hydradb-status>`);
//|     }
//|     return;
//@ end

//@ edit label:opencode tests/engine.test.mjs
//@ find
//| test("with an API key but no database, the short
//@ replace
//| test("with no API key, the prompt hook OpenCode runs returns the setup choice", async () => {
//|   const cwd = tempDir("nokey-prompt-ws");
//|   const env = { CLAUDE_PLUGIN_DATA: tempDir("nokey-prompt-data") };
//|   for (const extra of [{}, { HYDRADB_AUTO_RECALL: "false" }]) {
//|     const result = await runHook("user-prompt-submit", {
//|       cwd,
//|       env: { ...env, ...extra },
//|       stdin: JSON.stringify({ session_id: "tool", prompt: "deploy steps" })
//|     });
//|     assert.equal(result.code, 0);
//|     assertNoKeyChoice(JSON.parse(result.stdout).hookSpecificOutput.additionalContext);
//|   }
//|   const keyOnly = await runHook("user-prompt-submit", {
//|     cwd,
//|     env: { ...env, HYDRADB_API_KEY: "test-key" },
//|     stdin: JSON.stringify({ session_id: "tool", prompt: "deploy steps" })
//|   });
//|   assert.equal(keyOnly.stdout, "", "a key without a database injects nothing, as before");
//| });
//|
//| test("with an API key but no database, the short
//@ end

//@ edit label scripts/plugin.mjs
//@ find
//|     `# Claude Code session`,
//@ replace
//|     `# ${HOST.name} session`,
//@ end

//@ edit label scripts/plugin.mjs all
//@ find
//|     title: `Claude Code session ${sessionId}`,
//@ replace
//|     title: `${HOST.name} session ${sessionId}`,
//@ end

//@ edit label scripts/plugin.mjs
//@ find
//|     title: "Claude Code manual memory",
//@ replace
//|     title: `${HOST.name} manual memory`,
//@ end

//@ edit label scripts/lib/workspace-sync.mjs
//@ find
//| import { redactSecrets } from "./sanitize.mjs";
//@ replace
//| import { HOST } from "./host.mjs";
//| import { redactSecrets } from "./sanitize.mjs";
//@ end

//@ edit label scripts/lib/workspace-sync.mjs
//@ find
//|     source: "claude-code-plugin",
//@ replace
//|     source: HOST.source,
//@ end

//@ edit check scripts/check.mjs
//@ find
//|   "scripts/lib/hydra-client.mjs",
//|   "scripts/lib/sanitize.mjs",
//@ replace
//|   "scripts/lib/host.mjs",
//|   "scripts/lib/hydra-client.mjs",
//|   "scripts/lib/sanitize.mjs",
//@ end

//@ edit check scripts/check.mjs
//@ find
//| const inlineDataDir = path.join(tempHome, ".claude", "plugins", "data", "hydradb-inline");
//@ replace
//| const inlineDataDir = path.join(tempHome, "{{inlineHome}}", "plugins", "data", "hydradb-inline");
//@ end

//@ edit check-without-suite scripts/check.mjs
//@ find
//| const nestedCheck = Boolean(process.env.HYDRADB_E2E_NESTED_CHECK);
//@ replace
//@ end

//@ edit check-without-suite scripts/check.mjs
//@ find
//| // ── Simulated e2e tier (e2e/README.md): every hook and command against a local API ─
//| // The simulated tier itself runs this file to prove it stays offline, and sets
//| // HYDRADB_E2E_NESTED_CHECK so that run does not start the tier again.
//| if (!nestedCheck) {
//|   execFileSync(process.execPath, ["--test", path.join(root, "e2e/simulated.test.mjs")], {
//|     stdio: "inherit"
//|   });
//| }
//|
//@ replace
//@ end

//@ edit check-without-suite scripts/check.mjs
//@ find
//|     `${goldenResult.golden} golden --json shapes, and the simulated e2e tier.\n`
//@ replace
//|     `${goldenResult.golden} golden --json shapes.\n`
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//# The table-options bridge is gone; the envelope warnings still reach recall.
//@ find
//| test("query forwards additive options and preserves envelope warnings", async () => {
//|   let request;
//|   const wrapper = createHydraWrapper({ sdkClient: { query: async (args) => {
//|     request = args;
//|     return { success: true, data: { chunks: [] }, meta: { warnings: [{ code: "partial", collections: ["c"] }] } };
//|   } } });
//|   const result = await wrapper.context.query({ query: "q", include_table_sql: false, table_limit: 0 });
//|   assert.equal(request.includeTableSql, false);
//|   assert.equal(request.tableLimit, 0);
//|   assert.deepEqual(result.warnings, [{ code: "partial", collections: ["c"] }]);
//| });
//@ replace
//| test("query preserves envelope warnings", async () => {
//|   const wrapper = createHydraWrapper({ sdkClient: { query: async () =>
//|     ({ success: true, data: { chunks: [] }, meta: { warnings: [{ code: "partial", collections: ["c"] }] } })
//|   } });
//|   const result = await wrapper.context.query({ query: "q" });
//|   assert.deepEqual(result.warnings, [{ code: "partial", collections: ["c"] }]);
//| });
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//| test("recall forwards snake_case options through its wrapper", async () => {
//|   let request;
//|   const client = new HydraClient({ sdkClient: { query: async (args) => {
//|     request = args;
//|     return { success: true, data: { chunks: [] } };
//|   } } });
//|   await client.recallKnowledge("q", { include_table_sql: true, table_limit: 7 });
//|   assert.equal(request.includeTableSql, true);
//|   assert.equal(request.tableLimit, 7);
//| });
//|
//| test("HydraClient preserves
//@ replace
//| test("HydraClient preserves
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//| test("real SDK serializes per-request table options and preserves record keys", async () => {
//|   const sent = [];
//|   const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async (url, init) => {
//|     sent.push({ url: String(url), init, body: JSON.parse(init.body) });
//|     return new Response(JSON.stringify({ success: true, data: { chunks: [],
//|       tabular_data: { records: [{ customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } }] }
//|     } }), { status: 200, headers: { "content-type": "application/json" } });
//|   } });
//|   const [a, b] = await Promise.all([
//|     client.recallKnowledge("a", { include_table_sql: false, table_limit: 0 }),
//|     client.recallKnowledge("b", { include_table_sql: true, table_limit: 9 })
//|   ]);
//|   assert.deepEqual(a.tabularData.records[0], { customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } });
//|   assert.deepEqual(b.tabularData, a.tabularData);
//|   assert.deepEqual(sent.map(x => [x.body.query, x.body.include_table_sql, x.body.table_limit]).sort(), [["a", false, 0], ["b", true, 9]]);
//|   assert.ok(sent.every(x => x.init.signal && x.init.method === "POST"));
//|   assert.ok(sent.every(x => new Headers(x.init.headers).get("authorization")));
//| });
//@ replace
//| test("real SDK preserves table record keys", async () => {
//|   const client = new HydraClient({ apiKey: "test-key", tenantId: "db", fetch: async () =>
//|     new Response(JSON.stringify({ success: true, data: { chunks: [],
//|       tabular_data: { records: [{ customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } }] }
//|     } }), { status: 200, headers: { "content-type": "application/json" } })
//|   });
//|   const result = await client.recallKnowledge("a");
//|   assert.deepEqual(result.tabularData.records[0], { customerID: 1, customer_id: 2, nestedMap: { fieldID: 3, field_id: 4 } });
//| });
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//| test("agent context includes bounded table and warnings from real recall", async () => {
//@ replace
//| test("the server prompt's table is not repeated as structured fallback", async () => {
//|   const table = "| total |\n| --- |\n| 42 |";
//|   for (const llm_prompt of [table, `## Table query\n\nCounts and lists of the collection.\n\n${table}`]) {
//|     const client = new HydraClient({ apiKey: "test-key", tenantId: "db", sdkClient: { query: async () => ({
//|       success: true, data: { chunks: [], tabular_data: { records: [{ total: 42 }] }, llm_prompt }
//|     }) } });
//|     const context = buildHydraContextBlock({ query: "q", knowledge: await client.recallKnowledge("q") });
//|     assert.ok(context.includes(table));
//|     assert.doesNotMatch(context, /TABLE DATA/);
//|   }
//| });
//|
//| test("agent context includes bounded table and warnings from real recall", async () => {
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//| test("table bridge preserves SDK error handling and timeout cancellation", async () => {
//@ replace
//| test("recall keeps SDK error handling and timeout cancellation", async () => {
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//|   await assert.rejects(failing.recallKnowledge("q", { include_table_sql: true }), /403/);
//@ replace
//|   await assert.rejects(failing.recallKnowledge("q"), /403/);
//@ end

//@ edit openapi tests/openapi-query.test.mjs
//@ find
//|   await assert.rejects(slow.recallKnowledge("q", { table_limit: 2 }), /timed out|aborted|timeout/i);
//@ replace
//|   await assert.rejects(slow.recallKnowledge("q"), /timed out|aborted|timeout/i);
//@ end

//@ template e2e/lib/host.mjs
//| // The host that runs this plugin, as the suite needs to know it: where the host registers the
//| // plugin's hooks, which environment it hands the runner, the JSON shape it reads back from a
//| // hook, how its commands start the engine, and the labels the plugin stores. The engine is the
//| // same in every HydraDB coding-agent plugin; this table is what differs.
//|
//| export const HOST = Object.freeze({
//|   id: "{{id}}",
//|   name: "{{name}}",
//|   source: "{{source}}",
//|   // `nested`: { hooks: { Event: [{ matcher, hooks: [{ command, timeout, async }] }] } }.
//|   // `flat`: { hooks: { event: [{ command }] } }, with `async` naming the events the host runs
//|   // fire-and-forget.
//|   hooks: { file: "{{hooksFile}}", style: "{{hooksStyle}}", async: {{hooksAsync}} },
//|   // The variables the host sets for the plugin's root and data directories. With no data
//|   // variable the engine keeps its data in the project.
//|   env: { root: {{rootEnv}}, data: {{dataEnv}} },
//|   // `nested`: { hookSpecificOutput: { hookEventName, additionalContext } }.
//|   // `flat`: { additional_context }.
//|   output: "{{output}}",
//|   // How the host's commands and skills start the engine: `runner` is scripts/run-plugin.sh,
//|   // `node` is scripts/plugin.mjs.
//|   commands: "{{commands}}",
//|   // The stdin the host sends its hooks: `claude` (https://code.claude.com/docs/en/hooks) or
//|   // `cursor` (https://cursor.com/docs/hooks).
//|   payloads: "{{payloads}}",
//|   // The working directory a hook event runs in when it is not the project: `plugin`.
//|   hookCwd: {{hookCwd}},
//|   // The script the check command runs first, which must stay offline.
//|   check: "{{check}}",
//|   // A JS shim the host loads instead of a hooks file, or null.
//|   adapter: {{adapter}},
//|   // Live scenarios this host's own behaviour cannot pass, each with its finding id.
//|   known: {{known}}
//| });
//|
//| export const NOTE_TITLE = `${HOST.name} manual memory`;
//| export const sessionTitle = (sessionId) => `${HOST.name} session ${sessionId}`;
//| export const TRANSCRIPT_HEADING = `# ${HOST.name} session`;
//|
//| /** The surface key of a JS shim handler: `hook:<registration>[:<engine subcommand it starts>]`. */
//| export function adapterKey(registration) {
//|   const subcommand = HOST.adapter?.registrations[registration];
//|   return subcommand ? `hook:${registration}:${subcommand}` : `hook:${registration}`;
//| }
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| // Runs the shipped plugin the way Claude Code does: `bash scripts/run-plugin.sh <subcommand>`
//| // with the hook's stdin JSON, in a throwaway HOME, CLAUDE_PLUGIN_DATA and project directory.
//| // Nothing from the developer's environment reaches the subprocess except PATH.
//@ replace
//| // Runs the shipped plugin the way its host does: a hook is `bash scripts/run-plugin.sh <subcommand>`
//| // with the hook's stdin JSON, a command is started the way the host's commands start it, in a
//| // throwaway HOME, plugin data directory and project directory. Nothing from the developer's
//| // environment reaches the subprocess except PATH.
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| import { fileURLToPath } from "node:url";
//|
//| export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
//| const RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-plugin.sh");
//@ replace
//| import { fileURLToPath } from "node:url";
//|
//| import { HOST } from "./host.mjs";
//|
//| export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
//| const RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-plugin.sh");
//| const ENGINE = path.join(PLUGIN_ROOT, "scripts", "plugin.mjs");
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//|  * @param {{cwd: string, env: Record<string,string>, stdin?: string, timeoutMs?: number}} options
//|  * @returns {Promise<RunResult>}
//|  */
//| export function runPluginProcess(args, { cwd, env, stdin = "", timeoutMs = 60000 }) {
//|   const started = Date.now();
//|   return new Promise((resolve, reject) => {
//|     const child = spawn("bash", [RUNNER, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
//@ replace
//|  * @param {{cwd: string, env: Record<string,string>, stdin?: string, timeoutMs?: number, entry?: "runner"|"node", root?: string}} options
//|  * @returns {Promise<RunResult>}
//|  */
//| export function runPluginProcess(args, { cwd, env, stdin = "", timeoutMs = 60000, entry = "runner", root }) {
//|   const started = Date.now();
//|   const runner = root ? path.join(root, "scripts", "run-plugin.sh") : RUNNER;
//|   const [command, prefix] = entry === "node" ? [process.execPath, [ENGINE]] : ["bash", [runner]];
//|   return new Promise((resolve, reject) => {
//|     const child = spawn(command, [...prefix, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//|   return JSON.parse(trimmed);
//| }
//|
//| function randomId() {
//@ replace
//|   return JSON.parse(trimmed);
//| }
//|
//| /** The context a hook handed the host, read from its parsed stdout in the host's shape. */
//| export function hookContext(output) {
//|   return (HOST.output === "flat" ? output?.additional_context : output?.hookSpecificOutput?.additionalContext) ?? "";
//| }
//|
//| function randomId() {
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//|   const home = path.join(base, "home");
//|   const dataDir = path.join(base, "plugin-data");
//|   const workspace = path.join(base, `ws-${label}`);
//@ replace
//|   const home = path.join(base, "home");
//|   const workspace = path.join(base, `ws-${label}`);
//|   const dataDir = HOST.env.data.length ? path.join(base, "plugin-data") : path.join(workspace, ".hydradb-plugin-data");
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//|         HOME: home,
//|         CLAUDE_PLUGIN_DATA: dataDir,
//|         CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
//|         ...sandbox.settings,
//|         ...overrides
//|       };
//|     },
//|
//|     run(args, { stdin = "", env = {}, timeoutMs } = {}) {
//|       return runPluginProcess(args, { cwd: workspace, env: sandbox.env(env), stdin, timeoutMs });
//|     },
//@ replace
//|         HOME: home,
//|         ...Object.fromEntries(HOST.env.data.map((name) => [name, dataDir])),
//|         ...Object.fromEntries(HOST.env.root.map((name) => [name, PLUGIN_ROOT])),
//|         ...sandbox.settings,
//|         ...overrides
//|       };
//|     },
//|
//|     /** Run a command the way the host's commands and skills start the engine. */
//|     run(args, { stdin = "", env = {}, timeoutMs } = {}) {
//|       return runPluginProcess(args, { cwd: workspace, env: sandbox.env(env), stdin, timeoutMs, entry: HOST.commands });
//|     },
//|
//|     /**
//|      * Run the engine through scripts/run-plugin.sh, the way the host's hooks do, or with entry
//|      * `shell` a hook's own command line; `root` is another install of the plugin.
//|      */
//|     runHook(args, { stdin = "", env = {}, timeoutMs, cwd = workspace, root, entry = "runner" } = {}) {
//|       const rootEnv = root ? Object.fromEntries(HOST.env.root.map((name) => [name, root])) : {};
//|       return runPluginProcess(args, { cwd, env: sandbox.env({ ...rootEnv, ...env }), stdin, timeoutMs, entry, root });
//|     },
//|
//|     /** The plugin copied into its own install directory, for a host that runs hooks from there. */
//|     async install() {
//|       const dir = path.join(base, "install");
//|       await fs.cp(PLUGIN_ROOT, dir, {
//|         recursive: true,
//|         force: false,
//|         filter: (source) => !/[\\/](\.git|node_modules|e2e|\.hydradb-plugin-data)$/.test(source)
//|       });
//|       return dir;
//|     },
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| // The stdin Claude Code sends for each hook event, per https://code.claude.com/docs/en/hooks
//| // (common fields plus the event's own). The plugin reads only some of them; the rest are
//| // sent so a change that starts reading them is exercised with realistic values.
//@ replace
//| // The stdin a Claude-Code-style host sends for each hook event, per
//| // https://code.claude.com/docs/en/hooks (common fields plus the event's own). The plugin reads
//| // only some of them; the rest are sent so a change that starts reading them is exercised with
//| // realistic values.
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| /** Run one hook event the way hooks.json wires it: subcommand plus stdin JSON. */
//| export function runHook(sandbox, subcommand, input, options = {}) {
//|   return sandbox.run([subcommand], { ...options, stdin: JSON.stringify(input) });
//| }
//@ replace
//| /** Run one hook event the way the hooks file wires it: subcommand plus stdin JSON. */
//| export function runHook(sandbox, subcommand, input, options = {}) {
//|   return sandbox.runHook([subcommand], { ...options, stdin: JSON.stringify(input) });
//| }
//|
//| // The stdin Cursor sends, per https://cursor.com/docs/hooks: common fields plus the event's own.
//| function cursorInput(sandbox, sessionId, hookEventName, fields) {
//|   return {
//|     conversation_id: sessionId,
//|     generation_id: `gen-${randomId()}`,
//|     model: "claude-opus-5-5",
//|     hook_event_name: hookEventName,
//|     cursor_version: "3.2.0",
//|     workspace_roots: [sandbox.workspace],
//|     user_email: null,
//|     transcript_path: null,
//|     ...fields
//|   };
//| }
//|
//| // The events each kind of host fires for one session of one turn, in the order it fires them,
//| // and the stdin it sends for each. `data` holds the turn: prompt, reply, filePath, content.
//| const TURN = {
//|   claude: {
//|     SessionStart: (sandbox, sessionId) => hookInput.sessionStart(sandbox, sessionId),
//|     UserPromptSubmit: (sandbox, sessionId, data) => hookInput.userPromptSubmit(sandbox, sessionId, data.prompt),
//|     PostToolUse: (sandbox, sessionId, data) => hookInput.postToolUse(sandbox, sessionId, "Write", { file_path: data.filePath, content: data.content }),
//|     Stop: (sandbox, sessionId, data) => hookInput.stop(sandbox, sessionId, data.reply)
//|   },
//|   cursor: {
//|     sessionStart: (sandbox, sessionId) => cursorInput(sandbox, sessionId, "sessionStart", { session_id: sessionId, is_background_agent: false, composer_mode: "agent" }),
//|     beforeSubmitPrompt: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "beforeSubmitPrompt", { prompt: data.prompt, attachments: [] }),
//|     afterFileEdit: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "afterFileEdit", { file_path: data.filePath, edits: [{ old_string: "", new_string: data.content }] }),
//|     afterAgentResponse: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "afterAgentResponse", { text: data.reply }),
//|     stop: (sandbox, sessionId) => cursorInput(sandbox, sessionId, "stop", { status: "completed", loop_count: 0 })
//|   }
//| };
//|
//| /** The events this host fires for one turn, in order. */
//| export const TURN_EVENTS = Object.keys(TURN[HOST.payloads]);
//|
//| /**
//|  * Run a registered hook the way the host runs it: the stdin the host sends for its event, from
//|  * the working directory the host runs it in. A host that names the plugin's install directory in
//|  * a variable runs the hook's own command line, so a command that cannot reach the runner from
//|  * that directory fails here as it does there. `data` holds the turn: prompt, reply, filePath, content.
//|  */
//| export async function runHostHook(sandbox, hook, sessionId, data) {
//|   const stdin = JSON.stringify(TURN[HOST.payloads][hook.event](sandbox, sessionId, data));
//|   const fromPlugin = HOST.hookCwd[hook.event] === "plugin";
//|   const root = fromPlugin || HOST.env.root.length ? await sandbox.install() : undefined;
//|   const [args, entry] = HOST.env.root.length ? [[hook.command], "shell"] : [[hook.subcommand], "runner"];
//|   return { hook: hook.key, ...(await sandbox.runHook(args, { stdin, cwd: fromPlugin ? root : sandbox.workspace, root, entry })) };
//| }
//@ end

//@ edit suite e2e/lib/surface.mjs
//@ find
//| import { PLUGIN_ROOT } from "./sandbox.mjs";
//|
//| /** Each hook in hooks/hooks.json as `hook:<Event>:<subcommand>`, with its declared budget. */
//| export function registeredHooks() {
//|   const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks", "hooks.json"), "utf8"));
//|   const hooks = [];
//|   for (const [event, entries] of Object.entries(config.hooks || {})) {
//|     for (const entry of entries) {
//|       for (const hook of entry.hooks || []) {
//@ replace
//| import { HOST } from "./host.mjs";
//| import { PLUGIN_ROOT } from "./sandbox.mjs";
//|
//| /** Each hook in the host's hooks file as `hook:<Event>:<subcommand>`, with its declared budget. */
//| export function registeredHooks() {
//|   const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, HOST.hooks.file), "utf8"));
//|   const hooks = [];
//|   for (const [event, entries] of Object.entries(config.hooks || {})) {
//|     for (const entry of entries) {
//|       for (const hook of HOST.hooks.style === "flat" ? [{ ...entry, async: HOST.hooks.async.includes(event) }] : entry.hooks || []) {
//@ end

//@ edit suite e2e/lib/surface.mjs
//# The host flow runs a hook's own command line.
//@ find
//|           event,
//|           subcommand,
//|           matcher: entry.matcher || "",
//@ replace
//|           event,
//|           subcommand,
//|           command: hook.command || "",
//|           matcher: entry.matcher || "",
//@ end

//@ edit suite e2e/lib/surface.mjs
//@ find
//|   return hooks;
//| }
//|
//| /**
//|  * Every subcommand the dispatcher
//@ replace
//|   return hooks;
//| }
//|
//| // The engine's hook handlers, with the contract the engine is built for (the Claude Code
//| // plugin's hooks/hooks.json). A host that registers no hook for one still ships it, and the
//| // suite reaches it as `engine:<subcommand>` under that contract.
//| const ENGINE_CONTRACT = {
//|   "session-start": { async: false, timeoutMs: 15000 },
//|   "session-sync-hook": { async: true, timeoutMs: 120000 },
//|   "user-prompt-submit": { async: false, timeoutMs: 20000 },
//|   "post-tool-use": { async: true, timeoutMs: 120000 },
//|   stop: { async: false, timeoutMs: 20000 }
//| };
//| const ENGINE_HOOKS = Object.keys(ENGINE_CONTRACT);
//|
//| /** The surface keys that run `subcommand`: its registered hooks, or `engine:<subcommand>` when there are none. */
//| export function hookKeys(subcommand) {
//|   const keys = registeredHooks().filter((hook) => hook.subcommand === subcommand).map((hook) => hook.key);
//|   return keys.length || !ENGINE_HOOKS.includes(subcommand) ? keys : [`engine:${subcommand}`];
//| }
//|
//| /** The contract a run of `subcommand` is held to: its registered hook's, or the engine's own when the host registers none. */
//| export function hookSpec(subcommand) {
//|   return registeredHooks().find((hook) => hook.subcommand === subcommand) || { key: null, event: null, subcommand, ...ENGINE_CONTRACT[subcommand] };
//| }
//|
//| /**
//|  * Every subcommand the dispatcher
//@ end

//@ edit suite e2e/lib/surface.mjs
//@ find
//|   const hookSubcommands = new Set(registeredHooks().map((hook) => hook.subcommand));
//@ replace
//|   const hookSubcommands = new Set([...registeredHooks().map((hook) => hook.subcommand), ...ENGINE_HOOKS]);
//@ end

//@ edit suite e2e/lib/surface.mjs
//@ find
//| /** All keys a suite must cover: hooks, canonical commands, ingest modes and aliases. */
//| export function registeredSurface() {
//|   return [...registeredHooks().map((hook) => hook.key), ...registeredCommands().map((command) => command.key)];
//| }
//@ replace
//| /** All keys a suite must cover: hooks, engine hooks the host does not register, canonical commands, ingest modes and aliases. */
//| export function registeredSurface() {
//|   const hooks = registeredHooks();
//|   const unregistered = ENGINE_HOOKS.filter((subcommand) => !hooks.some((hook) => hook.subcommand === subcommand));
//|   return [...hooks.map((hook) => hook.key), ...unregistered.map((subcommand) => `engine:${subcommand}`), ...registeredCommands().map((command) => command.key)];
//| }
//@ end

//@ edit suite e2e/lib/results.mjs
//@ find
//| export function createResults({ surface, version, baseUrl, database }) {
//@ replace
//| export function createResults({ surface, host, version, baseUrl, database }) {
//@ end

//@ edit suite e2e/lib/results.mjs
//@ find
//|         surface,
//|         version,
//@ replace
//|         surface,
//|         host,
//|         version,
//@ end

//@ edit suite e2e/lib/results.mjs
//@ find
//|         `\nHydraDB plugin live e2e: ${totals}
//@ replace
//|         `\nHydraDB ${host} plugin live e2e: ${totals}
//@ end

//@ edit suite e2e/lib/results.mjs
//@ find
//|           `### HydraDB plugin live e2e`,
//@ replace
//|           `### HydraDB ${host} plugin live e2e`,
//@ end

//@ edit suite e2e/record.mjs
//@ find
//| import { createApi, throwawayDatabaseName } from "./lib/api.mjs";
//@ replace
//| import { createApi, throwawayDatabaseName } from "./lib/api.mjs";
//| import { HOST, NOTE_TITLE } from "./lib/host.mjs";
//@ end

//@ edit suite e2e/record.mjs
//@ find
//| const database = throwawayDatabaseName("plugin");
//@ replace
//| const database = throwawayDatabaseName(HOST.id);
//@ end

//@ edit suite e2e/record.mjs
//@ find
//| title: "Claude Code manual memory", source_id: "manual-memory:fixture" }
//@ replace
//| title: NOTE_TITLE, source_id: "manual-memory:fixture" }
//@ end

//@ edit suite e2e/record.mjs
//@ find
//|       source: "claude-code-plugin",
//@ replace
//|       source: HOST.source,
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//| import { HARNESS_HEADER } from "./lib/api.mjs";
//| import { createSandbox, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook } from "./lib/sandbox.mjs";
//| import { coverageGaps, registeredHooks } from "./lib/surface.mjs";
//@ replace
//| import { HARNESS_HEADER } from "./lib/api.mjs";
//| import { HOST, NOTE_TITLE, sessionTitle } from "./lib/host.mjs";
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook } from "./lib/sandbox.mjs";
//| import { coverageGaps, hookKeys, hookSpec } from "./lib/surface.mjs";
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//| const COMMAND_BUDGET_MS = 10000;
//| const HOOKS = Object.fromEntries(registeredHooks().map((hook) => [hook.subcommand, hook]));
//@ replace
//| const COMMAND_BUDGET_MS = 10000;
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//| /** What Claude Code requires of every hook run: never block, never hang, valid output. */
//| function assertHookContract(subcommand, run) {
//|   const hook = HOOKS[subcommand];
//@ replace
//| /** What the host requires of every hook run: never block, never hang, valid output. */
//| function assertHookContract(subcommand, run) {
//|   const hook = hookSpec(subcommand);
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     if (output.hookSpecificOutput) {
//|       assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
//|     }
//@ replace
//|     if (HOST.output === "flat") {
//|       assert.equal(output.hookSpecificOutput, undefined, `${subcommand} printed the nested shape this host does not read`);
//|     } else if (output.hookSpecificOutput && hook.event) {
//|       assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
//|     }
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     covers: ["hook:UserPromptSubmit:user-prompt-submit", "cmd:last-recall"],
//@ replace
//|     covers: [...hookKeys("user-prompt-submit"), "cmd:last-recall"],
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|       const context = parseStdoutJson(run.stdout)?.hookSpecificOutput?.additionalContext || "";
//@ replace
//|       const context = hookContext(parseStdoutJson(run.stdout));
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     covers: ["hook:Stop:stop"],
//@ replace
//|     covers: hookKeys("stop"),
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     covers: ["hook:PostToolUse:post-tool-use"],
//@ replace
//|     covers: hookKeys("post-tool-use"),
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     covers: ["hook:SessionStart:session-sync-hook"],
//@ replace
//|     covers: hookKeys("session-sync-hook"),
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|     { key: "hook:SessionStart:session-start", run: (sb) => runHook(sb, "session-start", hookInput.sessionStart(sb, "h1")), check: (run, sim) => {
//|       assertHookContract("session-start", run);
//|       assert.match(parseStdoutJson(run.stdout).hookSpecificOutput.additionalContext, /HydraDB is active for workspace/);
//|     } },
//@ replace
//|     { key: "session-start", covers: hookKeys("session-start"), run: (sb) => runHook(sb, "session-start", hookInput.sessionStart(sb, "h1")), check: (run, sim) => {
//|       assertHookContract("session-start", run);
//|       assert.match(hookContext(parseStdoutJson(run.stdout)), /HydraDB is active for workspace/);
//|     } },
//@ end

//@ edit suite e2e/simulated.test.mjs all
//@ find
//| parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext
//@ replace
//| hookContext(parseStdoutJson(hook.stdout))
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|         await entry.check(run, sim);
//|         covered.add(entry.key);
//@ replace
//|         await entry.check(run, sim);
//|         (entry.covers || [entry.key]).forEach((key) => covered.add(key));
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//|   test("the plugin never sends the harness marker header", () => {
//@ replace
//|   test("what the plugin stores is labelled with this host", async () => {
//|     const titled = archive
//|       .filter((request) => request.family === "ingest")
//|       .flatMap((request) => JSON.parse(request.form.memories || "[]"))
//|       .filter((item) => /^(manual-memory|claude-session):/.test(item.source_id || ""));
//|     assert.ok(titled.length > 0, "no note or session memory was recorded");
//|     for (const item of titled) {
//|       const sessionId = /^claude-session:(.*):memory$/.exec(item.source_id)?.[1];
//|       assert.equal(item.title, sessionId ? sessionTitle(sessionId) : NOTE_TITLE);
//|     }
//|     await isolated("labels", { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" }, async ({ sim, sb }) => {
//|       await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
//|       const run = await sb.run(["ingest", "--json"]);
//|       assert.equal(run.code, 0, run.stderr);
//|       const knowledge = sim.requests.filter((request) => request.family === "ingest").flatMap((request) => JSON.parse(request.form.app_knowledge || "[]"));
//|       assert.deepEqual(knowledge.map((item) => item.source), [HOST.source]);
//|     });
//|   });
//|
//|   test("the plugin never sends the harness marker header", () => {
//@ end

//@ edit suite e2e/simulated.test.mjs
//# The check command must stay offline from a configured shell, whichever script it starts.
//@ find
//|       const run = await runProcess(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "check.mjs")], {
//@ replace
//|       const run = await runProcess(process.execPath, [path.join(PLUGIN_ROOT, HOST.check)], {
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| import { createApi, throwawayDatabaseName } from "./lib/api.mjs";
//| import { expectCorrect } from "./lib/known.mjs";
//| import { createResults } from "./lib/results.mjs";
//| import { createSandbox, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook, writeTranscript } from "./lib/sandbox.mjs";
//| import { coverageGaps, registeredHooks } from "./lib/surface.mjs";
//@ replace
//| import { createApi, throwawayDatabaseName } from "./lib/api.mjs";
//| import { HOST, NOTE_TITLE, sessionTitle, TRANSCRIPT_HEADING } from "./lib/host.mjs";
//| import { expectCorrect } from "./lib/known.mjs";
//| import { createResults } from "./lib/results.mjs";
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook, runHostHook, TURN_EVENTS, writeTranscript } from "./lib/sandbox.mjs";
//| import { coverageGaps, hookKeys, hookSpec } from "./lib/surface.mjs";
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| const HOOKS = Object.fromEntries(registeredHooks().map((hook) => [hook.subcommand, hook]));
//|
//@ replace
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| const NOTE_TITLE = "Claude Code manual memory";
//|
//@ replace
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| const results = createResults({ surface: "plugin", version: VERSION,
//@ replace
//| const results = createResults({ surface: "plugin", host: HOST.id, version: VERSION,
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|   const hook = HOOKS[subcommand];
//|   assert.ok(!result.timedOut && result.durationMs < hook.timeoutMs, `${subcommand} took ${result.durationMs}ms`);
//|   if (!hook.async) assert.equal(result.code, 0, `${subcommand} exited ${result.code}: ${result.stderr}`);
//|   assert.notEqual(result.code, 2);
//|   const output = parseStdoutJson(result.stdout);
//|   if (output?.hookSpecificOutput) assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
//@ replace
//|   const hook = hookSpec(subcommand);
//|   assert.ok(!result.timedOut && result.durationMs < hook.timeoutMs, `${subcommand} took ${result.durationMs}ms`);
//|   if (!hook.async) assert.equal(result.code, 0, `${subcommand} exited ${result.code}: ${result.stderr}`);
//|   assert.notEqual(result.code, 2);
//|   const output = parseStdoutJson(result.stdout);
//|   if (HOST.output === "flat") assert.equal(output?.hookSpecificOutput, undefined, `${subcommand} printed the nested shape this host does not read`);
//|   else if (output?.hookSpecificOutput && hook.event) assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|     "# Claude Code session",
//@ replace
//|     TRANSCRIPT_HEADING,
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|   const memoryTitles = [NOTE_TITLE, `Claude Code session ${SESSION_ID}`, "CLAUDE.md"];
//@ replace
//|   const memoryTitles = [NOTE_TITLE, sessionTitle(SESSION_ID), "CLAUDE.md"];
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|       database = throwawayDatabaseName("plugin");
//@ replace
//|       database = throwawayDatabaseName(HOST.id);
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("hook.session_start", { covers: ["hook:SessionStart:session-start"] }, () => {
//@ replace
//| scenario("hook.session_start", { covers: hookKeys("session-start") }, () => {
//@ end

//@ edit suite e2e/live.test.mjs all
//@ find
//| parseStdoutJson(result.stdout).hookSpecificOutput.additionalContext
//@ replace
//| hookContext(parseStdoutJson(result.stdout))
//@ end

//@ edit suite e2e/live.test.mjs all
//@ find
//| parseStdoutJson(hook.stdout).hookSpecificOutput.additionalContext
//@ replace
//| hookContext(parseStdoutJson(hook.stdout))
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("recall.inject", { covers: ["hook:UserPromptSubmit:user-prompt-submit"] }, async () => {
//@ replace
//| scenario("recall.inject", { covers: hookKeys("user-prompt-submit") }, async () => {
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("capture.stop.session", { covers: ["hook:Stop:stop"] }, async () => {
//@ replace
//| scenario("capture.stop.session", { covers: hookKeys("stop") }, async () => {
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|   assert.equal(stored.source, "claude-code-plugin");
//@ replace
//|   assert.equal(stored.source, HOST.source);
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("ingest.knowledge.text", { covers: ["hook:SessionStart:session-sync-hook"] }, async () => {
//@ replace
//| scenario("ingest.knowledge.text", { covers: hookKeys("session-sync-hook") }, async () => {
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("ingest.knowledge.post_tool_use", { covers: ["hook:PostToolUse:post-tool-use"] }, async () => {
//@ replace
//| scenario("ingest.knowledge.post_tool_use", { covers: hookKeys("post-tool-use") }, async () => {
//@ end

//@ edit suite e2e/live.test.mjs
//# capture.host_flow: one turn through only the hooks this host registers.
//@ find
//|   memoryDoc: `# Memory doc ${token("md")}\n\nThe staging cluster restarts every Sunday at 02:00 UTC.\n`
//| };
//@ replace
//|   memoryDoc: `# Memory doc ${token("md")}\n\nThe staging cluster restarts every Sunday at 02:00 UTC.\n`,
//|   hostPrompt: `Which region hosts the ${token("hf")} audit log bucket for this project?`,
//|   hostReply: `The ${token("hf")} audit log bucket lives in eu-west-1 with a 400 day retention rule.`,
//|   hostDoc: `# Host flow ${token("hd")}\n\nSynced by the SessionStart hook the host registers.\n`,
//|   hostEdit: `# Edited ${token("he")}\n\nWritten by the agent and synced by the edit hook the host registers.\n`
//| };
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|   runs.reindexAlias = await memws.run(["reindex", "--json", "--force"]);
//|
//@ replace
//|   runs.reindexAlias = await memws.run(["reindex", "--json", "--force"]);
//|
//|   // One session through the hooks this host registers, run with the host's own stdin and
//|   // working directory, and no others.
//|   const hostFlow = await createSandbox("hostflow", { ...settings, HYDRADB_CAPTURE_MODE: "turn" });
//|   seed.sandboxes.hostFlow = hostFlow;
//|   // Its own file names, so no seed lookup by title can pick up what this session stores.
//|   await hostFlow.writeFile("docs/host-flow.md", TEXT.hostDoc);
//|   runs.hostFlow = [];
//|   for (const hook of TURN_EVENTS.flatMap((event) => registeredHooks().filter((entry) => entry.event === event))) {
//|     const filePath = hook.subcommand === "post-tool-use" ? await hostFlow.writeFile("docs/edited.md", TEXT.hostEdit) : "";
//|     runs.hostFlow.push(await runHostHook(hostFlow, hook, HOST_FLOW_SESSION, { prompt: TEXT.hostPrompt, reply: TEXT.hostReply, filePath, content: TEXT.hostEdit }));
//|   }
//|   runs.hostFlowState = await hostFlow.state();
//|
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| const SESSION_ID = `live-${run}`;
//@ replace
//| const SESSION_ID = `live-${run}`;
//| const HOST_FLOW_SESSION = `${SESSION_ID}-host`;
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//|   assert.ok(content.includes("Tuesday afternoon"), "the captured turn lost the assistant reply");
//| });
//|
//@ replace
//|   assert.ok(content.includes("Tuesday afternoon"), "the captured turn lost the assistant reply");
//| });
//|
//| // The scenarios above run every engine hook, registered or not, with Claude Code's stdin. These
//| // run only what the host itself runs for a session, so a host that never sends what the engine
//| // needs cannot pass with the suite's help.
//| const hostFlowRan = () => seed.runs.hostFlow?.map((result) => result.hook).join(", ") || "none";
//| const hostFlowTracked = () => Object.values(seed.runs.hostFlowState?.files || {}).map((file) => file.relPath);
//| // A host that registers nothing running a step has no flow to check for it.
//| function hostFlowScenario(id, subcommand, options, body) {
//|   if (registeredHooks().some((hook) => hook.subcommand === subcommand)) scenario(id, { ...options, finding: HOST.known[id] }, body);
//|   else skipScenario(id, `${HOST.name} registers nothing that runs ${subcommand}`);
//| }
//|
//| scenario("capture.host_flow", { finding: HOST.known["capture.host_flow"] }, async () => {
//|   const session = seed.runs.hostFlowState?.sessions?.[HOST_FLOW_SESSION] || {};
//|   assert.ok(session.lastCaptureHash, `a turn through the hooks ${HOST.name} registers (${hostFlowRan()}) captured nothing`);
//|   const id = await poll("the host-flow turn to be listed", async () =>
//|     (await api.listSources(seed.database, "memory")).find((item) => item.memory_id?.startsWith(`claude-turn:${HOST_FLOW_SESSION}:`))?.memory_id
//|   );
//|   const inspected = await poll("the host-flow turn to be readable", async () => {
//|     const response = await api.inspect(seed.database, id);
//|     return response.status === 200 ? response : null;
//|   }, { timeoutMs: 120000 });
//|   const content = JSON.stringify(inspected.body.data.content);
//|   assert.ok(content.includes(token("hf")), "the captured turn does not hold the conversation");
//|   assert.ok(content.includes("eu-west-1"), "the captured turn lost the assistant reply");
//| });
//|
//| hostFlowScenario("sync.host_flow", "session-sync-hook", {}, () => {
//|   assert.ok(hostFlowTracked().includes("docs/host-flow.md"), `the SessionStart hooks ${HOST.name} registers (${hostFlowRan()}) did not store the project's docs/host-flow.md; tracked: ${hostFlowTracked().slice(0, 4).join(", ") || "nothing"}`);
//| });
//|
//| hostFlowScenario("edit.host_flow", "post-tool-use", {}, () => {
//|   assert.ok(hostFlowTracked().includes("docs/edited.md"), `the edit hook ${HOST.name} registers (${hostFlowRan()}) did not store the edited file; tracked: ${hostFlowTracked().slice(0, 4).join(", ") || "nothing"}`);
//| });
//|
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| import { coverageGaps, hookKeys, hookSpec } from "./lib/surface.mjs";
//@ replace
//| import { coverageGaps, hookKeys, hookSpec, registeredHooks } from "./lib/surface.mjs";
//@ end

//@ edit suite e2e/README.md
//@ find
//| This suite runs the shipped plugin the way Claude Code runs it: each hook and command is a
//| subprocess of `bash scripts/run-plugin.sh <subcommand>`, fed the stdin JSON Claude Code sends
//| for that event, with its own `HOME`, `CLAUDE_PLUGIN_DATA` and project directory. No test imports
//| the plugin's internals. Nothing from your shell reaches the plugin except `PATH`.
//@ replace
//| This suite runs the shipped plugin the way {{name}} runs it: each hook in `{{hooksFile}}` is a
//| subprocess of `bash scripts/run-plugin.sh <subcommand>`, fed the stdin JSON the host sends for
//| that event, and each command is started the way the plugin's skills start it, with its own
//| `HOME`, {{dataEnvProse}} and project directory. No test imports the plugin's internals. Nothing
//| from your shell reaches the plugin except `PATH`.
//|
//| The engine under `scripts/` and this suite are kept the same as the Claude Code plugin's
//| (hydra-db/hydradb-claude-code). What differs per host is in two small files:
//| `scripts/lib/host.mjs` (the labels the plugin stores and its legacy environment prefix) and
//| `e2e/lib/host.mjs` (the hooks file, the environment the host sets, the hook output shape it
//| reads, and the labels the suite expects).
//@ end

//@ edit suite e2e/README.md
//@ find
//| - Creates one throwaway database (`e2e-plugin-<utc stamp>-<4 letters>`) over HTTP, because the
//@ replace
//| - Creates one throwaway database (`e2e-{{id}}-<utc stamp>-<4 letters>`) over HTTP, because the
//@ end

//@ edit suite e2e/README.md
//@ find
//| - Fails when a hook in `hooks/hooks.json`, a subcommand or alias in `scripts/plugin.mjs`, or
//@ replace
//| - Fails when a hook in `{{hooksFile}}`, a subcommand or alias in `scripts/plugin.mjs`, or
//@ end

//@ edit suite e2e/README.md
//@ find
//| - Each case checks the hook contract Claude Code relies on (never exit 2, never hang past the
//|   budget in `hooks/hooks.json`, print nothing or one valid JSON object), that the failure is
//@ replace
//| - Each case checks the hook contract the host relies on (never exit 2, never hang past the
//|   budget in `{{hooksFile}}`, print nothing or one JSON object in the shape the host reads), that the failure is
//@ end

//@ edit suite e2e/README.md
//@ find
//| - It also checks every recorded ingest body against the keys and types the API accepts, and
//|   that every registered hook and command ran at least once.
//@ replace
//| - It also checks every recorded ingest body against the keys and types the API accepts, that
//|   what the plugin stores is labelled with this host (`source: "{{source}}"` on synced files,
//|   `{{name}} manual memory` and `{{name}} session <id>` as memory titles), and that every registered
//|   hook and command ran at least once.
//@ end

//@ edit suite e2e/README.md
//@ find
//| - Fails when a hook in `{{hooksFile}}`, a subcommand or alias in `scripts/plugin.mjs`, or
//@ replace
//| - Runs one more session through only the hooks the host registers, with the host's own stdin
//|   and working directory (`capture.host_flow`, `sync.host_flow`, `edit.host_flow`), so a host
//|   that never sends what the engine needs cannot pass with the suite's help.
//| - Fails when a hook in `{{hooksFile}}`, a subcommand or alias in `scripts/plugin.mjs`, or
//@ end

//@ edit check:cursor scripts/check.mjs
//# Cursor's hooks.json is versioned and lists flat { command } entries per camelCase event; a turn
//# is captured from beforeSubmitPrompt, afterAgentResponse and stop.
//@ find
//| for (const hookName of ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"]) {
//|   const entries = hookConfig.hooks?.[hookName] || [];
//|   assert.ok(entries.length > 0, `${hookName} should be configured`);
//|   const commands = entries.flatMap((entry) => entry.hooks || []).map((hook) => hook.command || "");
//@ replace
//| assert.equal(hookConfig.version, 1, "Cursor hooks.json needs a top-level version");
//| // Cursor hooks are a flat list of { command } entries per event (no nested "hooks").
//| for (const hookName of ["sessionStart", "beforeSubmitPrompt", "afterFileEdit", "afterAgentResponse", "stop"]) {
//|   const entries = hookConfig.hooks?.[hookName] || [];
//|   assert.ok(entries.length > 0, `${hookName} should be configured`);
//|   const commands = entries.map((entry) => entry.command || "");
//@ end

//@ edit check:cursor scripts/check.mjs
//# Cursor's hook adapter is checked with the engine.
//@ find
//|   "scripts/lib/workspace-sync.mjs"
//| ];
//@ replace
//|   "scripts/lib/workspace-sync.mjs",
//|   "scripts/cursor-hook.mjs"
//| ];
//@ end

//@ edit check:cursor scripts/check.mjs
//# Cursor reads a flat { additional_context } from sessionStart.
//@ find
//| assert.match(sessionStartOutput.hookSpecificOutput?.additionalContext || "", /<hydradb-status>/);
//|
//@ replace
//| assert.match(sessionStartOutput.hookSpecificOutput?.additionalContext || "", /<hydradb-status>/);
//|
//| // Cursor output shape: session-start must emit a flat { additional_context }.
//| const cursorSessionStartRaw = execFileSync(
//|   process.execPath,
//|   [path.join(root, "scripts/plugin.mjs"), "session-start"],
//|   { env: { ...baseEnv, HYDRADB_HOOK_FORMAT: "cursor" }, encoding: "utf8" }
//| ).trim();
//| const cursorSessionStart = JSON.parse(cursorSessionStartRaw);
//| assert.ok(!("hookSpecificOutput" in cursorSessionStart), "cursor output must not use hookSpecificOutput");
//| assert.match(cursorSessionStart.additional_context || "", /<hydradb-status>/);
//|
//@ end

//@ template e2e/lib/adapter-driver.mjs
//| // Loads the plugin's JS shim the way its host does, hands it a fake host that records what the
//| // shim registers, and fires the handlers a plan names, in one process, so a shim that keeps state
//| // between events keeps it here too. Reads the plan as JSON on stdin and prints one JSON line:
//| // { registered, steps: [{ fire, result, spawned, error }] }. `spawned` lists the engine
//| // subcommands the shim started, read from the log the bash shim on PATH appends to.
//|
//| import fs from "node:fs";
//| import path from "node:path";
//| import { pathToFileURL } from "node:url";
//|
//| const textOf = (message) => (message?.content || []).map((block) => block?.text || "").join("\n");
//|
//| // Each kind loads its shim and maps a step's turn data onto the arguments its host passes.
//| const KINDS = {
//|   // DeepSeek Harness: a Cordis plugin, `apply(ctx, config)` registers `ctx.on(event, handler)`.
//|   async deepseek(root, file, config) {
//|     const plugin = await import(pathToFileURL(path.join(root, file)).href);
//|     const handlers = {};
//|     plugin.apply({ on: (name, handler) => (handlers[name] = handler) }, config);
//|     const user = (text) => [{ role: "user", content: [{ type: "text", text }], source: { kind: "user" } }];
//|     return {
//|       registered: Object.keys(handlers),
//|       fire: {
//|         "agent/created": async () => handlers["agent/created"]({ id: "agent" }),
//|         "agent/pre-step": async (data) => {
//|           const messages = user(data.prompt);
//|           const decision = await handlers["agent/pre-step"]({ agent: { id: data.sessionId }, messages, turn: 0, step: 0 }, async () => ({ kind: "enter", messages }));
//|           const added = decision.messages.length - messages.length;
//|           return { kind: decision.kind, kept: decision.messages.slice(added).every((message, i) => message === messages[i]), context: added > 0 ? textOf(decision.messages[0]) : "" };
//|         },
//|         "tools/post-execute": async (data) => ({
//|           next: await handlers["tools/post-execute"]({ tool: { name: "write_file" }, arguments: { file_path: data.filePath } }, { ok: true }, async () => "next")
//|         }),
//|         "session/event": async (data) =>
//|           handlers["session/event"]({ id: data.sessionId }, { type: "turn/end", message: { role: "assistant", content: [{ type: "text", text: data.reply }], source: { kind: "assistant" } } })
//|       }
//|     };
//|   },
//|
//|   // OpenClaw: the default export `hydradb(api)` registers `api.on(event, handler)`.
//|   async openclaw(root, file, config) {
//|     const plugin = await import(pathToFileURL(path.join(root, file)).href);
//|     const handlers = {};
//|     plugin.default({ config, on: (name, handler) => (handlers[name] = handler) });
//|     const ctx = (data) => ({ sessionId: data.sessionId, agentId: "main" });
//|     return {
//|       registered: Object.keys(handlers),
//|       fire: {
//|         session_start: async (data) => handlers.session_start({ sessionId: data.sessionId }, ctx(data)),
//|         before_prompt_build: async (data) => {
//|           const result = await handlers.before_prompt_build({ prompt: data.prompt, messages: [] }, ctx(data));
//|           return { returned: result === undefined ? null : Object.keys(result), context: result?.prependContext || "" };
//|         },
//|         after_tool_call: async (data) => handlers.after_tool_call({ toolName: "write", params: { path: data.filePath }, result: {} }, ctx(data)),
//|         agent_end: async (data) =>
//|           handlers.agent_end({ success: true, messages: [{ role: "user", content: data.prompt }, { role: "assistant", content: [{ type: "text", text: data.reply }] }] }, ctx(data))
//|       }
//|     };
//|   },
//|
//|   // OpenCode: the named export `HydraDB(input)` returns its hooks; `event` takes every bus event.
//|   async opencode(root, file) {
//|     const source = path.join(root, file);
//|     const plugin = await import(pathToFileURL(source).href);
//|     const hooks = await plugin.HydraDB({ directory: process.cwd(), worktree: process.cwd() });
//|     const events = [...fs.readFileSync(source, "utf8").matchAll(/event\?\.type === "([a-z.]+)"/g)].map((match) => `event:${match[1]}`);
//|     const event = (type, properties) => hooks.event({ event: { type, properties } });
//|     return {
//|       registered: [
//|         ...Object.keys(hooks.tool || {}).map((name) => `tool:${name}`),
//|         ...(hooks.event ? events : []),
//|         ...Object.keys(hooks).filter((name) => name !== "tool" && name !== "event")
//|       ],
//|       fire: {
//|         "chat.message": async (data) =>
//|           hooks["chat.message"]({ sessionID: data.sessionId }, { message: { sessionID: data.sessionId }, parts: [{ type: "text", text: data.prompt }] }),
//|         "experimental.chat.system.transform": async () => {
//|           const output = { system: [] };
//|           await hooks["experimental.chat.system.transform"]({}, output);
//|           return { context: output.system.join("\n") };
//|         },
//|         "event:file.edited": async (data) => event("file.edited", { file: data.filePath }),
//|         "event:message.part.updated": async (data) => event("message.part.updated", { part: { type: "text", text: data.reply, sessionID: data.sessionId } }),
//|         "event:session.idle": async (data) => event("session.idle", { sessionID: data.sessionId }),
//|         "tool:hydradb_recall": async (data) => ({ context: await hooks.tool.hydradb_recall.execute({ query: data.prompt }, {}) })
//|       }
//|     };
//|   }
//| };
//|
//| const chunks = [];
//| for await (const chunk of process.stdin) chunks.push(chunk);
//| const plan = JSON.parse(Buffer.concat(chunks).toString("utf8"));
//| // The shims run capture and sync in the background (scripts/lib/engine-runner.mjs); wait for
//| // those runs after each step, as a host would before it reads what they wrote.
//| const runnerFile = path.join(plan.root, "scripts", "lib", "engine-runner.mjs");
//| const engineRunner = fs.existsSync(runnerFile) ? await import(pathToFileURL(runnerFile).href) : null;
//| const spawnLog = process.env.E2E_SPAWN_LOG;
//| const spawned = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : []);
//|
//| const shim = await KINDS[plan.kind](plan.root, plan.file, plan.config || {});
//| const steps = [];
//| for (const step of plan.steps) {
//|   if (step.write) {
//|     fs.mkdirSync(path.dirname(step.write), { recursive: true });
//|     fs.writeFileSync(step.write, step.content, "utf8");
//|     continue;
//|   }
//|   const before = spawned().length;
//|   const entry = { fire: step.fire };
//|   try {
//|     const result = await shim.fire[step.fire](step.data || {});
//|     entry.result = result === undefined ? null : JSON.parse(JSON.stringify(result));
//|   } catch (error) {
//|     entry.error = String(error?.message || error);
//|   }
//|   await engineRunner?.whenIdle();
//|   entry.spawned = spawned().slice(before);
//|   steps.push(entry);
//| }
//| process.stdout.write(`${JSON.stringify({ registered: shim.registered, steps })}\n`);
//@ end

//@ edit suite e2e/lib/surface.mjs
//# A JS shim registers handlers instead of a hooks file.
//@ find
//| export function registeredHooks() {
//|   const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, HOST.hooks.file), "utf8"));
//@ replace
//| export function registeredHooks() {
//|   if (HOST.adapter) {
//|     // The shim's handlers, each with the engine subcommand the host table says it starts; the
//|     // simulated tier fires every one and checks both lists against the shim itself. The shim
//|     // discards the engine's exit code, so no handler can block the host.
//|     return Object.entries(HOST.adapter.registrations).map(([registration, subcommand]) => ({
//|       key: adapterKey(registration),
//|       event: null,
//|       registration,
//|       subcommand,
//|       matcher: "",
//|       async: true,
//|       timeoutMs: 30000
//|     }));
//|   }
//|   const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, HOST.hooks.file), "utf8"));
//@ end

//@ edit suite e2e/lib/surface.mjs
//@ find
//| import { HOST } from "./host.mjs";
//@ replace
//| import { adapterKey, HOST } from "./host.mjs";
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| const ENGINE = path.join(PLUGIN_ROOT, "scripts", "plugin.mjs");
//@ replace
//| const ENGINE = path.join(PLUGIN_ROOT, "scripts", "plugin.mjs");
//| const DRIVER = path.join(PLUGIN_ROOT, "e2e", "lib", "adapter-driver.mjs");
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//|   const [command, prefix] = entry === "node" ? [process.execPath, [ENGINE]] : ["bash", [runner]];
//@ replace
//|   const [command, prefix] = { node: [process.execPath, [ENGINE]], driver: [process.execPath, [DRIVER]], shell: ["bash", ["-c"]] }[entry] || ["bash", [runner]];
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| // The stdin Cursor sends, per https://cursor.com/docs/hooks: common fields plus the event's own.
//@ replace
//| /**
//|  * Load the plugin's JS shim with a fake host and fire `steps` in one process
//|  * (e2e/lib/adapter-driver.mjs), in the project directory with the sandbox's environment. A
//|  * `bash` first on PATH logs each engine subcommand the shim starts. Returns the run with its
//|  * parsed `output`: { registered, steps: [{ fire, result, spawned, error }] }.
//|  */
//| export async function runAdapter(sandbox, steps, { config = {}, env = {}, timeoutMs = 180000 } = {}) {
//|   const bin = path.join(sandbox.base, "bin");
//|   const log = path.join(sandbox.base, `spawned-${randomId()}.log`);
//|   await fs.mkdir(bin, { recursive: true });
//|   await fs.writeFile(path.join(bin, "bash"), `#!/bin/sh\nprintf '%s\\n' "$2" >> "$E2E_SPAWN_LOG"\nexec /bin/bash "$@"\n`, { mode: 0o755 });
//|   const plan = { kind: HOST.adapter.kind, root: PLUGIN_ROOT, file: HOST.adapter.file, config, steps };
//|   const run = await runPluginProcess([], {
//|     cwd: sandbox.workspace,
//|     env: sandbox.env({ PATH: `${bin}:${process.env.PATH || "/usr/bin:/bin"}`, E2E_SPAWN_LOG: log, ...env }),
//|     stdin: JSON.stringify(plan),
//|     timeoutMs,
//|     entry: "driver"
//|   });
//|   const last = run.stdout.trim().split("\n").pop();
//|   if (run.code !== 0 || !last) throw new Error(`the adapter driver exited ${run.code}: ${run.stderr.slice(0, 400)}`);
//|   return { ...run, output: JSON.parse(last) };
//| }
//|
//| /**
//|  * One turn through the shim the way its host fires it (HOST.adapter.turn), writing the edited
//|  * file just before the edit handler. Returns each step with the surface key it ran.
//|  */
//| export async function runAdapterTurn(sandbox, sessionId, data) {
//|   const filePath = path.join(sandbox.workspace, data.editPath);
//|   const steps = HOST.adapter.turn.flatMap((fire) => [
//|     ...(fire === HOST.adapter.edit ? [{ write: filePath, content: data.content }] : []),
//|     { fire, data: { sessionId, prompt: data.prompt, reply: data.reply, filePath } }
//|   ]);
//|   const run = await runAdapter(sandbox, steps);
//|   return run.output.steps.map((step) => ({ hook: adapterKey(step.fire), ...step }));
//| }
//|
//| // The stdin Cursor sends, per https://cursor.com/docs/hooks: common fields plus the event's own.
//@ end

//@ edit suite e2e/lib/sandbox.mjs
//@ find
//| import { HOST } from "./host.mjs";
//@ replace
//| import { adapterKey, HOST } from "./host.mjs";
//@ end

//@ edit suite e2e/live.test.mjs
//# A host that loads a JS shim runs its turn through the shim.
//@ find
//|   runs.hostFlow = [];
//|   for (const hook of TURN_EVENTS.flatMap((event) => registeredHooks().filter((entry) => entry.event === event))) {
//|     const filePath = hook.subcommand === "post-tool-use" ? await hostFlow.writeFile("docs/edited.md", TEXT.hostEdit) : "";
//|     runs.hostFlow.push(await runHostHook(hostFlow, hook, HOST_FLOW_SESSION, { prompt: TEXT.hostPrompt, reply: TEXT.hostReply, filePath, content: TEXT.hostEdit }));
//|   }
//@ replace
//|   runs.hostFlow = [];
//|   if (HOST.adapter) {
//|     runs.hostFlow = await runAdapterTurn(hostFlow, HOST_FLOW_SESSION, { prompt: TEXT.hostPrompt, reply: TEXT.hostReply, editPath: "docs/edited.md", content: TEXT.hostEdit });
//|   }
//|   for (const hook of HOST.adapter ? [] : TURN_EVENTS.flatMap((event) => registeredHooks().filter((entry) => entry.event === event))) {
//|     const filePath = hook.subcommand === "post-tool-use" ? await hostFlow.writeFile("docs/edited.md", TEXT.hostEdit) : "";
//|     runs.hostFlow.push(await runHostHook(hostFlow, hook, HOST_FLOW_SESSION, { prompt: TEXT.hostPrompt, reply: TEXT.hostReply, filePath, content: TEXT.hostEdit }));
//|   }
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| scenario("capture.host_flow", { finding: HOST.known["capture.host_flow"] }, async () => {
//@ replace
//| hostFlowScenario("capture.host_flow", "stop", { covers: HOST.adapter ? HOST.adapter.turn.map(adapterKey) : [] }, async () => {
//|   for (const step of seed.runs.hostFlow) assert.ok(!step.error && !step.code, `${step.hook} failed: ${step.error || `exit ${step.code}: ${step.stderr.slice(0, 200)}`}`);
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| test("surface.completeness", { skip: LIVE ? false : "HYDRADB_E2E is not 1" }, () => {
//@ replace
//| // Prompt-time recall is the shim's job: each path the host takes to recall (HOST.adapter.recall)
//| // must hand the host the stored note whole.
//| if (HOST.adapter) {
//|   scenario("adapter.recall", { covers: HOST.adapter.recall.flat().map(adapterKey) }, async () => {
//|     for (const fires of HOST.adapter.recall) {
//|       const prompt = `When can the payments service deploy, per ${token("pay")}?`;
//|       const run = await runAdapter(seed.sandboxes.notes, fires.map((fire) => ({ fire, data: { sessionId: `${SESSION_ID}-a`, prompt } })));
//|       assertNoKey(run);
//|       for (const step of run.output.steps) assert.ok(!step.error, `${step.fire} threw: ${step.error}`);
//|       const context = run.output.steps.map((step) => step.result?.context || "").join("\n");
//|       assert.ok(context.includes(TEXT.note), `${fires.join(" then ")} handed the host no context with the stored note: ${JSON.stringify(context.slice(0, 160))}`);
//|     }
//|   });
//| }
//|
//| test("surface.completeness", { skip: LIVE ? false : "HYDRADB_E2E is not 1" }, () => {
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| import { HOST, NOTE_TITLE, sessionTitle, TRANSCRIPT_HEADING } from "./lib/host.mjs";
//@ replace
//| import { adapterKey, HOST, NOTE_TITLE, sessionTitle, TRANSCRIPT_HEADING } from "./lib/host.mjs";
//@ end

//@ edit suite e2e/live.test.mjs
//@ find
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook, runHostHook, TURN_EVENTS, writeTranscript } from "./lib/sandbox.mjs";
//@ replace
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runAdapter, runAdapterTurn, runHook, runHostHook, TURN_EVENTS, writeTranscript } from "./lib/sandbox.mjs";
//@ end

//@ edit suite e2e/simulated.test.mjs
//# A JS shim is imported with a fake host and its handlers fired against the simulator.
//@ find
//| describe("whole run", () => {
//@ replace
//| describe("adapter handlers", { skip: HOST.adapter ? false : "this host loads no JS shim" }, () => {
//|   const registrations = Object.entries(HOST.adapter?.registrations || {});
//|
//|   test("the shim registers exactly the handlers the host table names", async () =>
//|     isolated("adapter-list", {}, async ({ sb }) => {
//|       const { output } = await runAdapter(sb, []);
//|       assert.deepEqual([...output.registered].sort(), registrations.map(([name]) => name).sort());
//|     })
//|   );
//|
//|   for (const [registration, subcommand] of registrations) {
//|     test(`${registration} starts ${subcommand || "no engine subcommand"}`, async () =>
//|       isolated("adapter-fire", {}, async ({ sim, sb }) => {
//|         const filePath = await sb.writeFile("docs/edited.md", "# Edited\nThe release train leaves on Thursdays.\n");
//|         const data = { sessionId: "sim-adapter", prompt: "When does the release train leave?", reply: "It leaves on Thursdays at nine.", filePath };
//|         const run = await runAdapter(sb, [{ fire: registration, data }]);
//|         assertNoKey(run);
//|         const [step] = run.output.steps;
//|         assert.equal(step.error, undefined, `${registration} threw`);
//|         assert.deepEqual(step.spawned, subcommand ? [subcommand] : []);
//|         if (subcommand) assert.ok(run.durationMs < 30000, `${registration} took ${run.durationMs}ms`);
//|         covered.add(adapterKey(registration));
//|       })
//|     );
//|   }
//|
//|   for (const result of ["500", "timeout", "non_json"]) {
//|     test(`recall that fails with ${result} leaves the host's turn as it was`, async () =>
//|       isolated("adapter-fail", {}, async ({ sim, sb }) => {
//|         sim.setResult("query", result);
//|         for (const fires of HOST.adapter.recall) {
//|           const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-fail", prompt: "When does the release train leave?" } })));
//|           assertNoKey(run);
//|           for (const step of run.output.steps) assert.equal(step.error, undefined, `${step.fire} threw on a failed recall`);
//|           const last = run.output.steps.at(-1).result;
//|           assert.ok(!last?.context || /recall was unavailable/.test(last.context), `${fires.join(" then ")} handed the host a failure as context: ${JSON.stringify(last)}`);
//|           if (last && "kept" in last) assert.ok(last.kind === "enter" && last.kept, "the shim changed the host's decision");
//|         }
//|       })
//|     );
//|   }
//|
//|   test("credentials in the plugin config reach the engine", { skip: HOST.adapter?.config ? false : "this shim takes no plugin config" }, async () =>
//|     isolated("adapter-config", { HYDRADB_API_KEY: "", HYDRADB_DATABASE: "", HYDRADB_BASE_URL: "" }, async ({ sim, sb }) => {
//|       const fires = HOST.adapter.recall[0];
//|       const config = { api_key: KEY, database: "config-db", base_url: sim.url };
//|       const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-config", prompt: "When does the release train leave?" } })), { config });
//|       assertNoKey(run);
//|       const queries = sim.requests.filter((request) => request.family === "query");
//|       assert.ok(queries.length > 0, "the engine sent no query with the config's credentials");
//|       assert.ok(queries.every((request) => request.json?.database === "config-db"), "the query did not use the config's database");
//|     })
//|   );
//| });
//|
//| describe("whole run", () => {
//@ end

//@ edit suite e2e/simulated.test.mjs
//@ find
//| import { HOST, NOTE_TITLE, sessionTitle } from "./lib/host.mjs";
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runHook } from "./lib/sandbox.mjs";
//@ replace
//| import { adapterKey, HOST, NOTE_TITLE, sessionTitle } from "./lib/host.mjs";
//| import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runAdapter, runHook } from "./lib/sandbox.mjs";
//@ end

//@ edit fork:deepseek scripts/check.mjs
//# The check fires the shim's handlers, which start the engine with this process's environment.
//@ find
//| import assert from "node:assert/strict"
//| import { apply, name } from "../index.js"
//|
//@ replace
//| import assert from "node:assert/strict"
//| import { apply, name } from "../index.js"
//|
//| // The checks fire the shim's handlers, which start the engine with this process's environment.
//| // A developer shell configured for HydraDB must not reach them, or the engine sends real
//| // requests with the developer's key.
//| for (const key of Object.keys(process.env)) {
//|   if (/^HYDRA(DB)?_/.test(key)) delete process.env[key]
//| }
//|
//@ end
