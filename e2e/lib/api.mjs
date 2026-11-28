// The harness's own HTTP calls: create and delete the throwaway database, and read back what a
// hook or command wrote where the plugin has no read command of its own. Every request carries
// X-HydraDB-E2E-Harness so a recording proxy can tell it apart from the plugin's traffic.

export const HARNESS_HEADER = "X-HydraDB-E2E-Harness";

/**
 * @param {{baseUrl: string, apiKey: string}} options
 */
export function createApi({ baseUrl, apiKey }) {
  const root = baseUrl.replace(/\/+$/g, "");

  async function request(method, route, { query, json, form, headers = {}, timeoutMs = 30000 } = {}) {
    const url = new URL(root + route);
    for (const [key, value] of Object.entries(query || {})) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        url.searchParams.append(key, entry);
      }
    }
    const init = {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "API-Version": "2",
        [HARNESS_HEADER]: "1",
        ...headers
      },
      signal: AbortSignal.timeout(timeoutMs)
    };
    if (json !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    } else if (form) {
      const body = new FormData();
      for (const [key, value] of Object.entries(form)) {
        body.append(key, value);
      }
      init.body = body;
    }
    const response = await fetch(url, init);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body
    };
  }

  async function ok(method, route, options) {
    const response = await request(method, route, options);
    if (response.status >= 300) {
      throw new Error(`${method} ${route} answered ${response.status}: ${JSON.stringify(response.body).slice(0, 400)}`);
    }
    return response.body?.data ?? response.body;
  }

  return {
    request,

    createDatabase: (database) => ok("POST", "/databases", { json: { database } }),

    async waitDatabaseReady(database, { timeoutMs = 180000, intervalMs = 3000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const data = await ok("GET", "/databases/status", { query: { database } });
        if (data?.infra?.ready_for_ingestion === true) {
          return data;
        }
        if (Date.now() > deadline) {
          throw new Error(`database ${database} not ready after ${timeoutMs}ms: ${JSON.stringify(data?.infra)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    },

    deleteDatabase: (database) => ok("DELETE", "/databases", { query: { database } }),

    /** Indexing status per source id: `{ [id]: { indexing_status, error_code, error_message } }`. */
    async sourceStatuses(database, ids) {
      const data = await ok("GET", "/context/status", { query: { database, ids: ids.join(",") } });
      return Object.fromEntries((data?.statuses || []).map((entry) => [entry.id, entry]));
    },

    /** Every source of one kind, all pages. */
    async listSources(database, type) {
      const items = [];
      for (let page = 1; ; page += 1) {
        const data = await ok("POST", "/context/list", { json: { database, type, page, page_size: 50 } });
        items.push(...(data?.user_memories || data?.sources || data?.items || []));
        if (!data?.pagination?.has_next) {
          return items;
        }
      }
    },

    async inspect(database, id) {
      return request("GET", "/context/inspect", { query: { database, id } });
    }
  };
}

/** Database name per the contract: e2e-<surface>-<utc yyyymmddhhmmss>-<4 lowercase chars>. */
export function throwawayDatabaseName(surface = "plugin") {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const letters = Array.from({ length: 4 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `e2e-${surface}-${stamp}-${letters}`;
}
