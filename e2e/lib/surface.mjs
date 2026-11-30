// What the plugin registers, read from the shipped files rather than listed by hand, so a
// new hook, subcommand, alias or ingest mode shows up here without anyone editing the suite.

import fs from "node:fs";
import path from "node:path";

import { PLUGIN_ROOT } from "./sandbox.mjs";

/** Each hook in hooks/hooks.json as `hook:<Event>:<subcommand>`, with its declared budget. */
export function registeredHooks() {
  const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks", "hooks.json"), "utf8"));
  const hooks = [];
  for (const [event, entries] of Object.entries(config.hooks || {})) {
    for (const entry of entries) {
      for (const hook of entry.hooks || []) {
        const subcommand = /run-plugin\.sh"?\s+([a-z-]+)/.exec(hook.command || "")?.[1];
        hooks.push({
          key: `hook:${event}:${subcommand}`,
          event,
          subcommand,
          matcher: entry.matcher || "",
          async: Boolean(hook.async),
          timeoutMs: (hook.timeout || 60) * 1000
        });
      }
    }
  }
  return hooks;
}

/**
 * Every subcommand the dispatcher in scripts/plugin.mjs accepts, plus each ingest mode flag
 * its usage text names. Hook subcommands are left to registeredHooks().
 */
export function registeredCommands() {
  const source = fs.readFileSync(path.join(PLUGIN_ROOT, "scripts", "plugin.mjs"), "utf8");
  const mainBody = source.slice(source.indexOf("async function main()"));
  const cases = [...mainBody.matchAll(/case "([a-z-]+)":/g)].map((match) => match[1]);
  const hookSubcommands = new Set(registeredHooks().map((hook) => hook.subcommand));

  const deprecatedBlock = /const DEPRECATED_COMMANDS = \{([\s\S]*?)\};/.exec(source)?.[1] || "";
  const deprecated = new Set(
    [...deprecatedBlock.matchAll(/"?([a-z-]+)"?\s*:/g)].map((match) => match[1])
  );

  const commands = [];
  for (const name of cases) {
    if (hookSubcommands.has(name)) {
      continue;
    }
    commands.push({ key: `${deprecated.has(name) ? "alias" : "cmd"}:${name}`, name, deprecated: deprecated.has(name) });
  }

  const usageBlock = /function usage\(\)[\s\S]*?\n\}/.exec(source)?.[0] || "";
  for (const match of usageBlock.matchAll(/plugin\.mjs ingest ((?:\[?--[a-z]+\]?\s*)+)/g)) {
    for (const flag of match[1].matchAll(/--([a-z]+)/g)) {
      if (flag[1] !== "json") {
        commands.push({ key: `cmd:ingest --${flag[1]}`, name: "ingest", flag: flag[1], deprecated: false });
      }
    }
  }

  const seen = new Set();
  return commands.filter((command) => !seen.has(command.key) && seen.add(command.key));
}

/** All keys a suite must cover: hooks, canonical commands, ingest modes and aliases. */
export function registeredSurface() {
  return [...registeredHooks().map((hook) => hook.key), ...registeredCommands().map((command) => command.key)];
}

/**
 * Keys with no scenario and no exclusion. `excluded` maps a key to the reason it is skipped.
 * Also reports exclusions and coverage claims for keys the plugin no longer registers.
 */
export function coverageGaps(coveredKeys, excluded = {}) {
  const registered = registeredSurface();
  const covered = new Set(coveredKeys);
  const registeredSet = new Set(registered);
  return {
    missing: registered.filter((key) => !covered.has(key) && !(key in excluded)),
    stale: [...new Set([...covered, ...Object.keys(excluded)])].filter((key) => !registeredSet.has(key))
  };
}
