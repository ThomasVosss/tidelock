// The page marks the secret as public (rec.secretOut = true) BEFORE the wallet is asked to send the
// claim, and the buy side does the same before the IceRoot signer's fee check. When the wallet
// refuses (the user presses Reject, or the account has no ETH for gas) or the fee check refuses,
// the secret never left the device, but from then on:
//   - every later claim skips the protective checks: the 45-minute reveal margin (sell) or the
//     150-block finality margin (buy) shrink to "60 seconds left" / "not yet expired";
//   - the page says "your secret is already public: claim again now" and drops the backup button.
// A claim pushed out that close to the expiry can land too late; its calldata still publishes the
// secret, and the resolver refunds its own lock and takes the user's (longer) lock with it.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate } from "../../src/client/swap.mjs";
import { ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { ICE_RESOLVER, ICE_USER, newSecret, sellAtClaim } from "./_lib.mjs";

test("sell: one rejected wallet prompt and the 45-minute reveal margin is gone", async () => {
  const s = await sellAtClaim();
  // First try: the wallet refuses before anything is broadcast (user rejection, code 4001).
  const rejecting = s.mkClients({
    walletSendHook: async ({ method }) => {
      if (method === "eth_sendTransaction") {
        const e = new Error("User rejected the request.");
        e.code = 4001;
        throw e;
      }
      return undefined;
    },
  });
  const m = s.market(rejecting.evmPub);
  await advance(m, s.rec, {});
  assert.equal(s.rec.state, "ready_to_claim");
  await assert.rejects(advance(m, s.rec, rejecting.act), /rejected/i);
  assert.equal(rejecting.walletLog.filter((r) => r.method === "eth_sendTransaction").length, 1);
  assert.equal(s.rec.secretOut, true, "marked public although nothing was broadcast");
  assert.equal(secretStillPrivate(s.rec), false, "the backup button disappears");

  // 2 h 50 min later: 10 minutes left on the resolver's lock, well under the 45-minute margin.
  await s.evm.warp(3 * 3600 - 10 * 60);
  await advance(m, s.rec, {});
  assert.equal(s.rec.state, "ready_to_claim");
  assert.match(s.rec.next, /already public/);

  // The user, told to hurry, presses Claim again: the claim goes out with 10 minutes left.
  const honest = s.mkClients();
  await advance(s.market(honest.evmPub), s.rec, honest.act);
  assert.equal(honest.walletLog.filter((r) => r.method === "eth_sendTransaction").length, 1, "claim sent inside the margin");

  // Control: the same lock, same time, a record that was never refused: the page does not reveal.
  const t = await sellAtClaim();
  await t.evm.warp(3 * 3600 - 10 * 60);
  const c = t.mkClients();
  await advance(t.market(c.evmPub), t.rec, c.act);
  assert.match(t.rec.next, /too little time/);
  assert.equal(c.walletLog.filter((r) => r.method === "eth_sendTransaction").length, 0);
});

test("buy: a claim refused for the fee (before any submit) removes the 150-block margin", async () => {
  const { secret, hashLock } = newSecret();
  const tip = { height: 1000, finalizedHeight: 1000, lowHeight: 1000 };
  const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, recipient: ICE_USER, sender: ICE_RESOLVER, amount: 10n ** 19n, hashLock, createdHeight: 900, expiryHeight: 2000, expiryFinal: false };
  const m = {
    market: { escrow: "0x" + "ee".repeat(20), evmChainId: 31337, iceGenesis: "ab".repeat(32) },
    timing: (await import("../../src/protocol.mjs")).DEFAULT_TIMING, fromBlock: 0, minConfirmations: 1,
    pool: { query: async () => [], publish: async () => [] },
    evmPub: { readContract: async () => ({ state: 1, expiry: BigInt(Math.floor(Date.now() / 1000) + 6 * 3600) }), getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }) },
    iceLock: async () => ({ ...lock }),
    iceStatus: async () => ({ ...tip }),
  };
  const rec = {
    v: 1, id: "aa".repeat(32), side: "buy", state: "resolver_locked", secret, notes: [],
    request: { id: "aa".repeat(32), side: "buy", rootAmount: (10n ** 19n).toString(), userIce: ICE_USER, userEvm: "0x" + "11".repeat(20), token: "0x" + "22".repeat(20), escrow: m.market.escrow, evmChainId: 31337, iceGenesis: "ab".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "33".repeat(20), resolverIce: ICE_RESOLVER, tokenAmount: "1000000", validUntil: 0 },
    userLock: "44".repeat(32), resolverLock: "55".repeat(32), resolverLockChecked: true, claimTx: null,
  };
  const sent = [];
  // The test-key signer's claim: refuses before submitting when the fee balance is short (round-1 L-3).
  const broke = { claim: async () => { throw new Error("this IceRoot address needs 1000 ROOT units for the claim fee: fund it first"); } };
  await advance(m, rec, { iceSigner: broke });
  assert.match(rec.next, /not sent/);
  assert.equal(rec.secretOut, true, "marked public although the claim was never submitted");

  // Later: 3 blocks before the expiry (the margin is 150). The funded signer claims anyway.
  tip.height = tip.finalizedHeight = tip.lowHeight = 1997;
  const funded = { claim: async (a) => { sent.push(a); return "tx"; } };
  await advance(m, rec, { iceSigner: funded });
  assert.equal(sent.length, 1, "claim submitted 3 blocks before the expiry");
  assert.equal(sent[0].secret, secret);

  // Control: a fresh record at the same height is refused by the margin.
  const fresh = { ...rec, secretOut: undefined, claimTx: null, state: "resolver_locked", notes: [] };
  const sent2 = [];
  await advance(m, fresh, { iceSigner: { claim: async (a) => { sent2.push(a); return "tx"; } } });
  assert.equal(sent2.length, 0);
});
