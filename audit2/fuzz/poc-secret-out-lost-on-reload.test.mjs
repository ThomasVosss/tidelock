// PoC (F-1, r2 only): the web app stores the record when advance() returns. If the Ethereum claim is
// broadcast and its receipt never comes (dropped, slow, tab closed while waiting), advance throws and
// the stored copy still says the secret is private. After a reload with less than 45 minutes left,
// the page refuses to claim ("wait for the refund ... never reveal your secret") while the secret is
// already public: the resolver takes the ROOT and refunds its tokens. On r3, act.persist saves
// secretOut before the wallet is asked, and this PoC fails at the marked assertion.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "./lib/poc-client.mjs";

test("SELL: a reload after a dropped claim forgets the secret is public", async () => {
  const F = await swapFixture("sell");
  await F.take();
  await F.resolverEvmLock(52 * 60); // 52 min left: enough for the first claim
  await F.warp(30);
  let saved = JSON.stringify(F.rec); // the copy in the browser's storage
  const persist = (r) => (saved = JSON.stringify(r)); // r3 passes this hook (r2 ignores it)
  F.drop = true;
  const err = await F.step({ evm: F.act(), persist });
  if (!err) saved = JSON.stringify(F.rec); // the app saves after a successful advance
  assert.ok(F.sent.some((x) => x.fn === "claim"), "the claim (with the secret) was broadcast");
  // the tab is reloaded 10 minutes later: the record comes from storage
  F.drop = false;
  await F.warp(10 * 60);
  for (const k of Object.keys(F.rec)) delete F.rec[k];
  Object.assign(F.rec, JSON.parse(saved));
  assert.notEqual(F.rec.secretOut, true, "the stored record says the secret is still private"); // fails on r3
  const n = F.sent.length;
  await F.step({ evm: F.act(), persist });
  assert.equal(F.sent.length, n, "the claim is not sent again");
  assert.match(F.rec.next, /too little time/);
});
