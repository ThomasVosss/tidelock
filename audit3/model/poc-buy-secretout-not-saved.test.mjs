// PoC (finding F5): BUY, the user's side. iceClaim sets rec.secretOut only after the signer has
// submitted the claim (the secret is then with every relay and in the pool), and never calls
// act.persist; the page saves the record only after advance() returns. advanceSell saves the flag
// first (R-11); the BUY path does not. A page closed in that window reloads a record that says the
// secret is private. If the claim is then dropped and fewer than finalityMarginBlocks are left, the
// reloaded client refuses to claim ("too little time") instead of resending, while the resolver
// already holds the secret and can take the tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { secretStillPrivate } from "../../src/client/swap.mjs";
import { T } from "./poc-lib.mjs";
import { swapFixture } from "../../audit2/fuzz/lib/poc-client.mjs";
import { iceLock, RESOLVER_ICE, USER_ICE } from "../../audit/resolver-vs-user/helpers.mjs";

test("BUY: a page closed while the ROOT claim is on its way reloads with the secret 'private' and stops claiming", async () => {
  const F = await swapFixture("buy");
  await F.take();
  // The resolver's ROOT lock: correct, final, the full 1 350 blocks.
  const l = iceLock({ sender: RESOLVER_ICE, recipient: USER_ICE, hashLock: F.rec.request.hashLock, amount: BigInt(F.rec.request.rootAmount), createdHeight: F.tip.height - 20, expiryHeight: F.tip.height + T.iceShortBlocks });
  F.locks[l.lockId] = l;
  F.pool.locked.push(F.lockedMsg(l.lockId));

  let saved = structuredClone(F.rec); // what the page has stored after its last tick
  const persist = (r) => (saved = structuredClone(r));
  // The user's claim is broadcast (and then dropped: the fake signer does not apply it).
  await F.step({ evm: F.act(), iceSigner: F.iceSigner, persist });
  assert.equal(F.sent.filter((x) => x.fn === "ice-claim").length, 1, "the claim with the secret went out");
  assert.equal(F.rec.secretOut, true, "in memory the secret is out");
  assert.ok(!saved.secretOut, "but nothing was saved before the claim was sent");

  // The page closes before its save; it reopens with 400 blocks left.
  Object.keys(F.rec).forEach((k) => delete F.rec[k]);
  Object.assign(F.rec, saved);
  await F.warp((T.iceShortBlocks - 20 - 400) * 8);
  for (let i = 0; i < 3; i++) await F.step({ evm: F.act(), iceSigner: F.iceSigner, persist });
  assert.equal(F.sent.filter((x) => x.fn === "ice-claim").length, 1, "the claim is never sent again");
  assert.equal(secretStillPrivate(F.rec), true, "the record still treats the public secret as private");
  assert.match(F.rec.next, /Checking the resolver's ROOT lock|too little|Not claiming/);
});
