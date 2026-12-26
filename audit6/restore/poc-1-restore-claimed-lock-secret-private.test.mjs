// MEDIUM. A restore ignores what the chain already says about the secret.
//
// Every backup the page offers is made while the secret is still private (the button is shown only
// while secretStillPrivate(rec)), so every genuine backup carries secretOut = false. The typical
// restore is "my claim went out, then the device died": the secret is public (in a mempool or on a
// chain), and the resolver may already have taken the user's lock with it. checkSwapBackup reads
// the user's own lock from the chain but never looks at its state: a lock that is already CLAIMED
// (the resolver used the secret) comes back with secretOut = false. advance() then applies the
// pre-reveal rules (reveal margin of 1 h on a sale, 450-block finality margin and every relay
// agreeing on a purchase) and refuses to claim, although the secret is public and the counterparty
// already has the user's side. Near the end of the resolver's lock the user loses both sides.
//
// The PoCs pass while the bug is present (no claim is sent) and fail once the restore marks the
// secret as out when the user's lock is claimed on chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSwapBackup } from "../../src/client/restore.mjs";
import { advance } from "../../src/client/swap.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { ETH, HASH, NETWORK, RES_EVM, RES_ICE, ROOT, USER_EVM, USER_ICE, fakeEvmAct, fakeMarket, nowS, swapFile, tokens } from "./lib.mjs";

const opts = (m) => ({ m, tokens, network: NETWORK, existing: {}, testKeyAddress: USER_ICE });

test("sale restored after the resolver took the ROOT: the page refuses to claim the tokens", async () => {
  const chain = {
    // the resolver already claimed the user's ROOT lock with the secret
    userIceLock: { kind: "htlc", state: "claimed", assetId: ROOT_ASSET_ID, sender: USER_ICE, recipient: RES_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 5000, createdHeight: 1000, closedHeight: 1500, expiryFinal: false },
    // the resolver's token lock for the user is still open, 30 min left
    resEvmLock: { state: 1, sender: RES_EVM, recipient: USER_EVM, token: ETH, amount: 490000000000000n, hashLock: "0x" + HASH, expiry: BigInt(nowS() + 1800) },
    tip: { height: 2000, finalizedHeight: 1990 },
  };
  const m = fakeMarket(chain);
  const { rec } = await checkSwapBackup(swapFile({}, "sell"), opts(m));
  assert.equal(rec.secretOut, false, "the restored record treats the secret as private");

  const { act, sent } = fakeEvmAct(m);
  await advance(m, rec, { evm: act, persist: async () => {} });
  assert.equal(sent.length, 0, "no claim is sent");
  assert.match(rec.next, /too little time/);

  // The same record, knowing what the chain shows (the secret is out), claims at once.
  const { rec: rec2 } = await checkSwapBackup(swapFile({}, "sell"), opts(m));
  rec2.secretOut = true;
  const w2 = fakeEvmAct(m);
  await advance(m, rec2, { evm: w2.act, persist: async () => {} });
  assert.equal(w2.sent.length, 1, "with secretOut the claim goes out");
});

test("purchase restored after the resolver took the tokens: the page refuses to claim the ROOT", async () => {
  const chain = {
    // the resolver already claimed the user's token lock with the secret
    userEvmLock: { state: 2, sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: 490000000000000n, hashLock: "0x" + HASH, expiry: BigInt(nowS() + 30000) },
    // the resolver's ROOT lock for the user: open, final, 400 blocks (about 53 min) left
    resIceLock: { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, sender: RES_ICE, recipient: USER_ICE, amount: 5n * ROOT, hashLock: HASH, expiryHeight: 2400, createdHeight: 1000, expiryFinal: false },
    tip: { height: 2000, finalizedHeight: 1990 },
  };
  const m = fakeMarket(chain);
  const { rec } = await checkSwapBackup(swapFile({}, "buy"), opts(m));
  assert.equal(rec.secretOut, false, "the restored record treats the secret as private");

  let claims = 0;
  const iceSigner = { claim: async () => (claims++, "claim-tx") };
  await advance(m, rec, { iceSigner, persist: async () => {} });
  assert.equal(claims, 0, "no ROOT claim is sent, although the resolver already has the tokens");
  assert.notEqual(rec.state, "claiming");
});
