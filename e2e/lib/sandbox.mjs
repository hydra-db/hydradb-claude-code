// Runs the shipped plugin the way Claude Code does: `bash scripts/run-plugin.sh <subcommand>`
// with the hook's stdin JSON, in a throwaway HOME, CLAUDE_PLUGIN_DATA and project directory.
// Nothing from the developer's environment reaches the subprocess except PATH.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-plugin.sh");

/**
 * @typedef {object} RunResult
 * @property {number|null} code
 * @property {string|null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} durationMs
 * @property {boolean} timedOut
 */

/**
 * Spawn the plugin entry point and collect what it printed.
 * @param {string[]} args - subcommand and its arguments
 * @param {{cwd: string, env: Record<string,string>, stdin?: string, timeoutMs?: number}} options
 * @returns {Promise<RunResult>}
 */
export function runPluginProcess(args, { cwd, env, stdin = "", timeoutMs = 60000 }) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [RUNNER, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        durationMs: Date.now() - started,
        timedOut
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

/**
 * Parse stdout as exactly one JSON value, or return undefined when stdout is empty.
 * Throws when stdout holds anything that is not one JSON document.
 */
export function parseStdoutJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return undefined;
  }
  return JSON.parse(trimmed);
}

function randomId() {
  return crypto.randomBytes(6).toString("hex");
}

/**
 * One isolated plugin installation: its own HOME, data dir and project directory.
 * `settings` are the HYDRADB_* variables the plugin reads; everything else is fixed.
 */
export async function createSandbox(label, settings = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `hydradb-e2e-${label}-`)));
  const home = path.join(base, "home");
  const dataDir = path.join(base, "plugin-data");
  const workspace = path.join(base, `ws-${label}`);
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(path.join(workspace, ".git"), { recursive: true });

  const sandbox = {
    label,
    base,
    home,
    dataDir,
    workspace,
    workspaceName: path.basename(workspace),
    settings: { ...settings },

    env(overrides = {}) {
      return {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: home,
        CLAUDE_PLUGIN_DATA: dataDir,
        CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
        ...sandbox.settings,
        ...overrides
      };
    },

    run(args, { stdin = "", env = {}, timeoutMs } = {}) {
      return runPluginProcess(args, { cwd: workspace, env: sandbox.env(env), stdin, timeoutMs });
    },

    async writeFile(relPath, content) {
      const filePath = path.join(workspace, relPath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content, "utf8");
      return filePath;
    },

    async removeFile(relPath) {
      await fs.rm(path.join(workspace, relPath), { force: true });
    },

    async state() {
      try {
        return JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
      } catch {
        return null;
      }
    },

    async writeState(state) {
      await fs.writeFile(path.join(dataDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
    },

    async cleanup() {
      await fs.rm(base, { recursive: true, force: true });
    }
  };
  return sandbox;
}

// The stdin Claude Code sends for each hook event, per https://code.claude.com/docs/en/hooks
// (common fields plus the event's own). The plugin reads only some of them; the rest are
// sent so a change that starts reading them is exercised with realistic values.

function transcriptPath(sandbox, sessionId) {
  return path.join(sandbox.home, ".claude", "projects", sandbox.workspaceName, `${sessionId}.jsonl`);
}

function common(sandbox, sessionId, hookEventName) {
  return {
    session_id: sessionId,
    transcript_path: transcriptPath(sandbox, sessionId),
    cwd: sandbox.workspace,
    permission_mode: "default",
    hook_event_name: hookEventName
  };
}

export const hookInput = {
  sessionStart(sandbox, sessionId, source = "startup") {
    return { ...common(sandbox, sessionId, "SessionStart"), source, model: "claude-opus-5-5" };
  },

  userPromptSubmit(sandbox, sessionId, prompt) {
    return { ...common(sandbox, sessionId, "UserPromptSubmit"), prompt };
  },

  postToolUse(sandbox, sessionId, toolName, toolInput) {
    const filePath = toolInput.file_path || toolInput.notebook_path || "";
    return {
      ...common(sandbox, sessionId, "PostToolUse"),
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: { filePath, type: toolName === "Write" ? "create" : "update" },
      tool_use_id: `toolu_${randomId()}`,
      duration_ms: 12
    };
  },

  stop(sandbox, sessionId, lastAssistantMessage, { stopHookActive = false } = {}) {
    return {
      ...common(sandbox, sessionId, "Stop"),
      stop_hook_active: stopHookActive,
      last_assistant_message: lastAssistantMessage,
      background_tasks: [],
      session_crons: []
    };
  }
};

/**
 * Write the session transcript JSONL that `transcript_path` points at, one user and one
 * assistant entry per turn, in the shape Claude Code stores.
 */
export async function writeTranscript(sandbox, sessionId, turns) {
  const filePath = transcriptPath(sandbox, sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let parentUuid = null;
  const lines = [];
  for (const turn of turns) {
    const userUuid = crypto.randomUUID();
    lines.push({
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: sandbox.workspace,
      sessionId,
      version: "2.1.300",
      type: "user",
      message: { role: "user", content: turn.user },
      uuid: userUuid,
      timestamp: new Date().toISOString()
    });
    const assistantUuid = crypto.randomUUID();
    lines.push({
      parentUuid: userUuid,
      isSidechain: false,
      userType: "external",
      cwd: sandbox.workspace,
      sessionId,
      version: "2.1.300",
      type: "assistant",
      message: {
        id: `msg_${randomId()}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: turn.assistant }],
        stop_reason: "end_turn",
        usage: { input_tokens: 12, output_tokens: 40 }
      },
      uuid: assistantUuid,
      timestamp: new Date().toISOString()
    });
    parentUuid = assistantUuid;
  }
  await fs.writeFile(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return filePath;
}

/** Run one hook event the way hooks.json wires it: subcommand plus stdin JSON. */
export function runHook(sandbox, subcommand, input, options = {}) {
  return sandbox.run([subcommand], { ...options, stdin: JSON.stringify(input) });
}
