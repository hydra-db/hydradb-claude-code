import assert from "node:assert/strict";
import test from "node:test";

import { createHydraWrapper, HydraBillingError, parseBillingRefusal } from "../scripts/lib/hydra/index.mjs";

const MESSAGE = "This call is not part of a claimable database. Ask the owner to claim it using the original claim link.";
const RESET = "2099-01-01T00:00:00Z";
const codes = ["PLAN_LIMITED", "DAILY_READ_LIMIT", "DAILY_LIMIT"];

function body(code, claimable = true) {
  return {
    success: false,
    data: null,
    error: { code, message: MESSAGE },
    detail: { error_code: code, message: MESSAGE, claimable, counter: "thinking_queries", used: 0, limit: 0, resets_at: RESET }
  };
}

for (const code of codes) {
  test(`${code} preserves claim recovery in errors and persisted blocks without inventing an upgrade URL`, async () => {
    let calls = 0;
    let kept;
    const wrapper = createHydraWrapper({
      apiKey: "offline-claim-key",
      tenantId: "db",
      baseUrl: "https://offline.invalid",
      fetch: async () => {
        calls++;
        return new Response(JSON.stringify(body(code)), { status: 402, headers: { "content-type": "application/json", "retry-after": "0" } });
      },
      onBillingChange: (blocks) => { kept = blocks; }
    });
    const surface = code === "DAILY_READ_LIMIT" ? "read" : "write";
    const invoke = () => surface === "read"
      ? wrapper.context.query({ query: "note", kind: "memory" })
      : wrapper.context.ingest({ kind: "memory", memories: "[]" });
    await assert.rejects(invoke, (error) => {
      assert.ok(error instanceof HydraBillingError);
      assert.equal(error.message, MESSAGE);
      assert.equal(error.upgradeUrl, undefined);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(kept[surface].message, MESSAGE);
    assert.equal(kept[surface].upgradeUrl, undefined);
    assert.equal(kept[surface].resetsAt, code === "PLAN_LIMITED" ? null : RESET);
    const restored = createHydraWrapper({
      apiKey: "offline-claim-key", tenantId: "db", billingBlocks: JSON.parse(JSON.stringify(kept)),
      skipWhileBlocked: true, fetch: async () => assert.fail("persisted refusal must not send")
    });
    const repeat = () => surface === "read"
      ? restored.context.query({ query: "note" })
      : restored.context.ingest({ kind: "memory", memories: "[]" });
    await assert.rejects(repeat, (error) => error instanceof HydraBillingError && error.skipped && error.message === MESSAGE);
  });

  for (const claimable of [undefined, false, "true", 1, null, {}, []]) {
    test(`${code} retains ordinary billing behavior for ${JSON.stringify(claimable)}`, () => {
      const value = body(code, claimable);
      if (claimable === undefined) delete value.detail.claimable;
      const refusal = parseBillingRefusal(402, value);
      assert.equal(refusal.upgradeUrl, "https://app.hydradb.com/upgrade");
      assert.equal(refusal.message, code === "PLAN_LIMITED"
        ? "Your HydraDB workspace is read-only until you add a plan: https://app.hydradb.com/upgrade"
        : `Daily thinking_queries limit reached (0/0); resets at ${RESET}`);
    });
  }
}

test("claimable metadata and messages survive a string body using canonical error details", () => {
  const refusal = parseBillingRefusal(402, JSON.stringify({
    error: { code: "PLAN_LIMITED", message: MESSAGE, details: { claimable: true } }
  }));
  assert.equal(refusal.message, MESSAGE);
  assert.equal(refusal.upgradeUrl, undefined);
});

test("claimable server messages are redacted before entering persisted blocks", async () => {
  let kept;
  const wrapper = createHydraWrapper({
    apiKey: "offline-secret-for-redaction",
    tenantId: "db",
    fetch: async () => new Response(JSON.stringify({
      error: { code: "PLAN_LIMITED", message: "Claim recovery offline-secret-for-redaction" },
      detail: { claimable: true }
    }), { status: 402, headers: { "content-type": "application/json" } }),
    onBillingChange: (blocks) => { kept = blocks; }
  });
  await assert.rejects(() => wrapper.context.ingest({ kind: "memory", memories: "[]" }), HydraBillingError);
  assert.match(kept.write.message, /Claim recovery/);
  assert.doesNotMatch(kept.write.message, /offline-secret-for-redaction/);
});
