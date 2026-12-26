// MEDIUM (incomplete fix, client patch 01 / U-4). advanceBuy reads the resolver's ROOT lock from any
// relay once the secret is out. The patch made the "open" branch give the token refund priority once
// the user's token lock has expired ("the refund below goes first, whatever a relay says about the
// ROOT lock"), but the "claimed" branch, also fed by the any-relay read, returns before the refund
// in every case: one relay that says "claimed" (while the other is down, or disagrees) keeps the
// page asking for a ROOT claim forever and never offers the refund of the expired token lock.
//
// The case: the desktop wallet (manual signer). The page showed the secret (secretOut), the user did
// not claim in time, the ROOT lock expired, and the user's token lock expired too: the only thing
// left is the refund of the tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, createMarket } from "../../src/client/swap.mjs";
import { ICE_RESOLVER, ICE_USER, ROOT_ASSET_ID, newSecret } from "../../audit3/client/_lib.mjs";

const nowS = () => Math.floor(Date.now() / 1000);

test("purchase: one relay saying 'claimed' while the other is down blocks the refund of an expired token lock", async () => {
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const escrow = "0x" + "2".repeat(40);
  const rec = {
    v: 1, id, side: "buy", state: "ready_to_claim", secret, boardSecret: "11".repeat(32), iceMode: "wallet", secretOut: true,
    request: { id, side: "buy", rootAmount: "1000", userIce: ICE_USER, userEvm: "0x" + "1".repeat(40), token: "0x" + "e".repeat(40), escrow, evmChainId: 31337, iceGenesis: "cd".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "3".repeat(40), resolverIce: ICE_RESOLVER, tokenAmount: "5", validUntil: 0, id: "33".repeat(32), pubkey: "44".repeat(32) },
    userLock: "55".repeat(32), resolverLock: "66".repeat(32), resolverLockChecked: true, claimTx: null, notes: [],
  };
  // The user's token lock: open, expired an hour ago.
  const tokenLock = { state: 1, sender: rec.request.userEvm, recipient: rec.quote.resolverEvm, token: rec.request.token, amount: 5n, hashLock: `0x${hashLock}`, expiry: BigInt(nowS() - 3600) };
  const evmPub = { readContract: async () => tokenLock, getBlock: async () => ({ timestamp: BigInt(nowS()), baseFeePerGas: 1n }), getContractEvents: async () => [], getBlockNumber: async () => 100n };
  const pool = { subscribe: () => () => {}, query: async () => [], publish: async () => [] };
  const rootLock = { lockId: rec.resolverLock, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n, sender: ICE_RESOLVER, recipient: ICE_USER, hashLock, state: "claimed", createdHeight: 500, closedHeight: 1700, expiryHeight: 1850, expiryFinal: false };
  const liar = { lock: async () => rootLock, status: async () => ({ height: 5000, finalizedHeight: 4990 }) };
  const down = { lock: async () => { throw new Error("HTTP 503"); }, status: async () => { throw new Error("HTTP 503"); } };
  const m = createMarket({ ice: { genesisHash: "cd".repeat(32), hrp: "tice", minRelays: 2 }, evm: { chainId: 31337, escrow, fromBlock: 0, minConfirmations: 1 } }, { pool, evmPub, ice: liar, iceAll: [liar, down] });

  for (let i = 0; i < 3; i++) {
    await advance(m, rec, {});
    assert.notEqual(rec.state, "refund_due", "the refund is offered");
  }
  assert.equal(rec.state, "ready_to_claim");
  assert.match(rec.next, /claim again now/);

  // Control: with the same records, a relay that says "open" gives the refund priority (the patch's rule).
  rootLock.state = "open";
  await advance(m, rec, {});
  assert.equal(rec.state, "refund_due", "control: the open branch refunds first");
});
