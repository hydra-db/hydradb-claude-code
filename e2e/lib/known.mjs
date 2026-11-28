// Scenarios that expose a product bug assert the correct behaviour and carry the id of the
// finding that tracks it (ENG-5284). They report as node:test TODO while the bug is present,
// and fail once it is fixed so the marker has to come off.

/**
 * Run `check`. With a finding id, a failure becomes a TODO and a pass becomes a failure.
 * @param {import("node:test").TestContext} t
 * @param {string|null|undefined} findingId
 * @param {() => unknown} check
 * @returns {Promise<"pass"|"known_issue">}
 */
export async function expectCorrect(t, findingId, check) {
  if (!findingId) {
    await check();
    return "pass";
  }
  try {
    await check();
  } catch (error) {
    t.todo(`${findingId}: ${String(error.message).split("\n")[0]}`);
    return "known_issue";
  }
  throw new Error(`${findingId} no longer reproduces here; remove its marker from this scenario`);
}
