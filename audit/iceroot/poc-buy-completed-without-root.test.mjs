// PoC (BUY ROOT, src/client/swap.mjs advance): once the user's IceRoot claim has been sent, the secret
// is public (IceRoot mempool, the relay it was sent to). If that claim does not land (dropped from the
// pool, evicted, censored by the relay, refused for the fee), two things go wrong:
//   A. the resolver claims the user's token lock with the secret, and advance() then reports
//      "completed: you received the ROOT" from the token lock's state alone, and stops for good,
//      while the resolver's ROOT lock is still open (the resolver refunds it after expiry);
//   B. with fewer than finalityMarginBlocks left, advance() never re-sends the claim, although the
//      secret is already out and the chain would still accept a claim (it accepts one while the
//      finalized height is below the expiry).
// Either way the user loses the tokens and gets no ROOT.
//
// No devnet needed (chain views are in-process objects). Run:
//   node --test audit/iceroot/poc-buy-completed-without-root.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, createMarket } from "../../src/client/swap.mjs";
import { newBoardKey } from "../../src/board/nostr.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { ADDR, hex32 } from "./_lib.mjs";

function world() {
  const now = Math.floor(Date.now() / 1000);
  const secret = hex32();
  const hashLock = hex32(); // only compared as text here
  const resolverLock = hex32();
  const st = {
    tip: 2_000, finalized: 1_990,
    rootLock: { lockId: resolverLock, kind: "htlc", assetId: "0".repeat(64), amount: 200n * 10n ** 18n, sender: ADDR.resolver, recipient: ADDR.user, state: "open", createdHeight: 1_500, hashLock, expiryHeight: 3_000, expiryFinal: false, secret: null },
    tokenLock: { state: 1, sender: "0x" + "bb".repeat(20), recipient: "0x" + "aa".repeat(20), token: "0x" + "cc".repeat(20), amount: 52_000_000n, hashLock: "0x" + hashLock, expiry: now + 8 * 3600 },
    claimsSent: 0,
  };
  const ice = {
    lock: async (id) => (id === resolverLock ? { ...st.rootLock } : null),
    status: async () => ({ height: st.tip, finalizedHeight: st.finalized, synced: true }),
    incomingHashLocks: async () => [{ lock_id: resolverLock, sender: ADDR.resolver }],
  };
  const evmPub = {
    readContract: async ({ functionName }) => (functionName === "getLock" ? { ...st.tokenLock } : null),
    getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
  };
  const pool = { subscribe: () => () => {}, publish: async () => {}, query: async () => [] };
  const m = createMarket({ ice: { genesisHash: "00".repeat(32), hrp: "tice" }, evm: { chainId: 1, escrow: "0x" + "11".repeat(20) } }, { pool, evmPub, ice });
  const request = { id: hex32(), pubkey: hex32(), side: "buy", rootAmount: st.rootLock.amount.toString(), userIce: ADDR.user, userEvm: st.tokenLock.sender, token: st.tokenLock.token, escrow: "0x" + "11".repeat(20), evmChainId: 1, hashLock };
  const quote = { id: hex32(), pubkey: hex32(), tokenAmount: st.tokenLock.amount.toString(), resolverIce: ADDR.resolver, resolverEvm: st.tokenLock.recipient };
  const rec = { v: 1, id: request.id, side: "buy", state: "user_locked", secret, boardSecret: newBoardKey(), request, quote, userLock: hex32(), resolverLock: null, claimTx: null, notes: [] };
  // The user's key signer: the claim is handed to the relay, which accepts it; it never lands.
  const act = { iceSigner: { claim: async () => { st.claimsSent++; return hex32(); } } };
  return { st, m, rec, act };
}

test("A: the resolver's token claim is taken as proof that the user got the ROOT", async () => {
  const { st, m, rec, act } = world();
  await advance(m, rec, act);
  assert.equal(rec.state, "claiming");
  assert.equal(st.claimsSent, 1, "the secret is now out");

  // The resolver reads the secret from the pool and claims the user's tokens. The IceRoot claim
  // was dropped: the ROOT lock is still open.
  st.tokenLock.state = 2;
  await advance(m, rec, act);
  console.log(`  state=${rec.state}: "${rec.next}"; ROOT lock is ${st.rootLock.state}`);
  assert.equal(rec.state, "completed");
  assert.match(rec.next, /you received the ROOT/);
  assert.equal(st.rootLock.state, "open");

  // Later calls do nothing: advance() returns at once for a completed record, even after the
  // two-minute resend window.
  rec.claimSentAt = 0;
  for (let i = 0; i < 3; i++) await advance(m, rec, act);
  assert.equal(st.claimsSent, 1, "the claim is never sent again; the resolver refunds the ROOT after expiry");
  m.close();
});

test("B: with less than the margin left, a dropped claim is never re-sent although the secret is out", async () => {
  const { st, m, rec, act } = world();
  await advance(m, rec, act);
  assert.equal(st.claimsSent, 1);
  // The claim did not land; 120 s later and with 100 blocks left the client looks again.
  rec.claimSentAt = 0;
  st.tip = 2_900;
  st.finalized = 2_890; // the chain still accepts a claim: finalized height < expiry height
  for (let i = 0; i < 3; i++) await advance(m, rec, act);
  console.log(`  state=${rec.state}: "${rec.next}"; claims sent: ${st.claimsSent}`);
  assert.equal(st.claimsSent, 1, "no second claim");
  assert.ok(st.rootLock.expiryHeight - st.tip < DEFAULT_TIMING.finalityMarginBlocks);
  assert.ok(st.finalized < st.rootLock.expiryHeight, "a claim would still be valid on chain");
  m.close();
});
