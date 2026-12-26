// Global quote-budget DoS. maxQuotesPerMinute (default 30) caps quotes SIGNED per minute across all
// requesters. Per-user limits key on the user's EVM/IceRoot address, but those are free to mint, so
// a Sybil attacker sends one request from each of many fresh identities and consumes the whole
// global budget; honest users then hit "quote budget for this minute used up" and get nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, freshIce, newSecret, randomEvm, until, sleep, ROOT, logged } from "./lib.mjs";

test("a Sybil burst exhausts maxQuotesPerMinute; honest users get no quote", async () => {
  const env = await setup({ config: { maxQuotesPerMinute: 30, maxRequestsPerUser: 5 } });
  try {
    // 30 requests from fresh identities (tiny size so inventory is never the limit).
    let quoted = 0;
    for (let i = 0; i < 30; i++) {
      const { address: userIce } = await freshIce();
      const r = await env.request({ side: "sell", rootAmount: 10n * ROOT, userIce, userEvm: randomEvm(), hashLock: newSecret().hashLock });
      if (await until(() => env.quotes.get(r.request.id)?.length, 1500)) quoted++;
    }
    assert.ok(quoted >= 25, `attacker drew ${quoted} quotes, saturating the minute budget`);
    // Honest user, same minute.
    const { address: hIce } = await freshIce();
    const honest = await env.request({ side: "sell", rootAmount: 10n * ROOT, userIce: hIce, userEvm: randomEvm(), hashLock: newSecret().hashLock });
    const got = await until(() => env.quotes.get(honest.request.id)?.length, 3000);
    assert.equal(got, false, "honest user starved while the budget is spent");
    assert.ok(logged(/quote budget for this minute used up/), "budget refusal logged");
    console.log(`attacker consumed the 30/min budget with ${quoted} capital-free requests; cost ~= ${quoted} signed Nostr events`);
  } finally {
    await env.close();
  }
});
