// The live run's results file (HYDRADB_E2E_RESULTS), stdout summary and GitHub step summary.

import fs from "node:fs/promises";

/**
 * @typedef {{id: string, status: "pass"|"fail"|"skip"|"known_issue", duration_ms?: number, detail?: string}} ScenarioResult
 */

export function createResults({ surface, version, baseUrl, database }) {
  const startedAt = new Date();
  /** @type {ScenarioResult[]} */
  const scenarios = [];

  return {
    database,
    record(entry) {
      scenarios.push(entry);
    },

    async write() {
      const report = {
        surface,
        version,
        base_url: baseUrl,
        database: this.database,
        started_at: startedAt.toISOString().replace(/\.\d+Z$/, "Z"),
        duration_ms: Date.now() - startedAt.getTime(),
        scenarios
      };
      if (process.env.HYDRADB_E2E_RESULTS) {
        await fs.writeFile(process.env.HYDRADB_E2E_RESULTS, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      }

      const counts = {};
      for (const entry of scenarios) counts[entry.status] = (counts[entry.status] || 0) + 1;
      const totals = Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(", ");
      const lines = scenarios.map((entry) => `${entry.status.padEnd(11)} ${entry.id}${entry.detail ? `  (${entry.detail})` : ""}`);
      process.stdout.write(
        `\nHydraDB plugin live e2e: ${totals} in ${Math.round(report.duration_ms / 1000)}s against ${baseUrl}\n${lines.join("\n")}\n`
      );

      if (process.env.GITHUB_STEP_SUMMARY) {
        const markdown = [
          `### HydraDB plugin live e2e`,
          ``,
          `${totals} in ${Math.round(report.duration_ms / 1000)}s, database \`${this.database}\`.`,
          ``,
          ...scenarios.map((entry) => `- ${entry.status}: \`${entry.id}\`${entry.detail ? `: ${entry.detail}` : ""}`),
          ``
        ].join("\n");
        await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, markdown, "utf8");
      }
      return report;
    }
  };
}
