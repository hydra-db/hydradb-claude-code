// Runs the engine (scripts/run-plugin.sh) for a host that loads the plugin as a JS module in its
// own process: OpenCode, OpenClaw and the DeepSeek Harness. Claude Code, Codex, Cursor, Grok and
// Muse start the runner themselves and do not use this file.
//
// A blocking child-process call there freezes the whole host (its TUI, or every channel of a
// gateway) for as long as the API takes to answer. This runner never blocks the event loop:
//   run()    the host needs the output (recall): awaited, and stopped after recallTimeoutMs
//   start()  the host needs no output (capture, sync): returns at once, the run continues in
//            the background and is stopped after backgroundTimeoutMs
// Runs that share a lane happen one at a time, in the order they were asked for. One session's
// recall and capture share a lane, so a capture never reads the next turn's prompt and two
// captures of one session never reach the API out of order. Other sessions are not held up.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "run-plugin.sh");

// Claude Code gives its prompt and stop hooks 20 s and its background hooks 120 s.
const RECALL_TIMEOUT_MS = 20000;
const BACKGROUND_TIMEOUT_MS = 120000;

// Every run not yet finished, across all runners, for whenIdle().
const pending = new Set();

/**
 * Resolve when every engine run started so far has finished.
 * @returns {Promise<void>}
 */
export async function whenIdle() {
  while (pending.size) {
    await Promise.allSettled([...pending]);
  }
}

/**
 * Start one engine run and resolve with its stdout ("" when it was stopped or failed to start).
 * Each run gets its own process group: the time limit stops the runner and everything it
 * started, and a Ctrl-C in the host's terminal does not stop a capture halfway. The host process
 * stays up until its runs end, so a one-shot host run does not exit before its last turn is saved.
 */
function spawnEngine(runner, subcommand, stdin, env, timeoutMs, background) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("bash", [runner, subcommand], {
        env,
        detached: true,
        stdio: ["pipe", background ? "ignore" : "pipe", "ignore"]
      });
    } catch {
      resolve("");
      return;
    }
    const out = [];
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      try {
        // The negative pid stops the whole group: bash and the node process it started.
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
      resolve("");
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk) => out.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stopped ? "" : Buffer.concat(out).toString("utf8"));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.runner] the engine runner script (default scripts/run-plugin.sh)
 * @param {() => NodeJS.ProcessEnv} [options.env] the environment for each run, read when it starts
 * @param {number} [options.recallTimeoutMs] how long run() waits before it stops the engine
 * @param {number} [options.backgroundTimeoutMs] how long a start() run may take
 */
export function createEngineRunner({
  runner = RUNNER,
  env = () => process.env,
  recallTimeoutMs = RECALL_TIMEOUT_MS,
  backgroundTimeoutMs = BACKGROUND_TIMEOUT_MS
} = {}) {
  const lanes = new Map();

  function enqueue(lane, task) {
    const previous = lanes.get(lane) ?? Promise.resolve();
    const done = previous.then(task, task);
    lanes.set(lane, done);
    pending.add(done);
    done.finally(() => {
      pending.delete(done);
      if (lanes.get(lane) === done) lanes.delete(lane);
    });
    return done;
  }

  return {
    /**
     * Run the engine and resolve with its stdout, after the runs already in `lane`.
     * @param {string} subcommand the engine subcommand, for example user-prompt-submit
     * @param {string} stdin the hook JSON for the engine
     * @param {{ lane?: string, env?: NodeJS.ProcessEnv }} [options]
     * @returns {Promise<string>} stdout, or "" when the run was stopped at its time limit
     */
    run(subcommand, stdin, { lane = "default", env: runEnv } = {}) {
      return enqueue(lane, () => spawnEngine(runner, subcommand, stdin, runEnv ?? env(), recallTimeoutMs, false));
    },

    /**
     * Start the engine in the background, after the runs already in `lane`, and return at once.
     * @param {string} subcommand the engine subcommand, for example stop
     * @param {string} stdin the hook JSON for the engine
     * @param {{ lane?: string, env?: NodeJS.ProcessEnv }} [options]
     */
    start(subcommand, stdin, { lane = "default", env: runEnv } = {}) {
      enqueue(lane, () => spawnEngine(runner, subcommand, stdin, runEnv ?? env(), backgroundTimeoutMs, true));
    }
  };
}
