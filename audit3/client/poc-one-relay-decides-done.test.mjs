// After the secret is out, the purchase reads the ROOT lock and the tip from "any relay that
// answers" (m.iceLockAny / m.iceStatusAny, round-2 fix C-2), and the same reads now also decide
// "completed": the round-1 rule H-2 ("done only when the ROOT lock is claimed on every relay, in a
// final block") no longer holds. With two configured relays (mainnet requires two), one that is
// down or rate-limited for one tick and one that lies are enough: the liar says "claimed, final",
// the page records the swap as completed, and `advance` never looks at it again (completed is
// terminal). The user's claim is never sent again; the resolver, which saw the secret, takes the
// user's tokens.
//
// The sale has the same shape: when the relays disagree or one fails, the fallback read of the
// user's own ROOT lock comes from any relay, and "refunded" is terminal too: one lying relay ends
// the swap with "Your ROOT came back to you" while the lock is still open, so no refund is ever
// offered.
//
// Run: node --test audit3/client/poc-one-relay-decides-done.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, createMarket } from "../../src/client/swap.mjs";
import { ICE_RESOLVER, ICE_USER, ROOT_ASSET_ID, newSecret } from "./_lib.mjs";

const nowS = () => Math.floor(Date.now() / 1000);

function relay(name, { lock, status }) {
  const r = { name, down: false, lock: async () => { if (r.down) throw new Error(`${name}: HTTP 429`); return typeof lock === "function" ? lock() : lock; }, status: async () => { if (r.down) throw new Error(`${name}: HTTP 429`); return status; } };
  return r;
}

function setup(side) {
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const escrow = "0x" + "2".repeat(40);
  const rec = {
    v: 1, id, side, state: side === "buy" ? "claiming" : "resolver_locked", secret, boardSecret: "11".repeat(32), iceMode: "key",
    request: { id, side, rootAmount: "1000", userIce: ICE_USER, userEvm: "0x" + "1".repeat(40), token: "0x" + "e".repeat(40), escrow, evmChainId: 31337, iceGenesis: "cd".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "3".repeat(40), resolverIce: ICE_RESOLVER, tokenAmount: "5", validUntil: 0, id: "33".repeat(32), pubkey: "44".repeat(32) },
    userLock: "55".repeat(32), resolverLock: "66".repeat(32), resolverLockChecked: true, notes: [],
  };
  const pool = { subscribe: () => () => {}, query: async () => [], publish: async () => [] };
  const evmLock = { state: 1, sender: rec.quote.resolverEvm, recipient: rec.request.userEvm, token: rec.request.token, amount: 5n, hashLock: `0x${hashLock}`, expiry: BigInt(nowS() + 8 * 3600) };
  const evmPub = {
    readContract: async () => evmLock,
    getBlock: async () => ({ timestamp: BigInt(nowS()), baseFeePerGas: 1n }),
    getContractEvents: async () => [], getBlockNumber: async () => 100n, getTransactionReceipt: async () => null,
  };
  return { rec, pool, evmPub, hashLock, escrow };
}

test("purchase: one relay down and one lying make the swap 'completed' while the ROOT lock is open", async () => {
  const { rec, pool, evmPub, hashLock, escrow } = setup("buy");
  rec.secretOut = true; // the claim went out once
  rec.claimTx = "77".repeat(32);
  rec.claimSentAt = nowS() - 60;
  const open = { lockId: rec.resolverLock, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n, sender: ICE_RESOLVER, recipient: ICE_USER, hashLock, state: "open", createdHeight: 500, closedHeight: null, expiryHeight: 1600, expiryFinal: false };
  const honest = relay("honest", { lock: open, status: { height: 1000, finalizedHeight: 990 } });
  const liar = relay("liar", { lock: { ...open, state: "claimed", closedHeight: 995 }, status: { height: 1001, finalizedHeight: 1000 } });
  const m = createMarket({ ice: { genesisHash: "cd".repeat(32), hrp: "tice", minRelays: 2 }, evm: { chainId: 31337, escrow, fromBlock: 0, minConfirmations: 1 } }, { pool, evmPub, ice: honest, iceAll: [honest, liar] });
  let claims = 0;
  const iceSigner = { claim: async () => (claims++, "88".repeat(32)) };

  honest.down = true; // one tick where the honest relay answers 429
  await advance(m, rec, { iceSigner });
  assert.equal(rec.state, "completed", "the lying relay alone made the swap completed");
  assert.match(rec.next, /^Done: you received the ROOT/);

  honest.down = false; // the honest relay is back and shows the lock open
  for (let i = 0; i < 3; i++) await advance(m, rec, { iceSigner });
  assert.equal(rec.state, "completed", "completed is terminal: the page never reads the lock again");
  assert.equal(claims, 0, "the user's claim is never sent again, though the lock is open for the user");
  assert.equal((await honest.lock()).state, "open");
});

test("sale: one lying relay ends the swap as 'refunded' while the user's ROOT lock is open", async () => {
  const { rec, pool, evmPub, hashLock, escrow } = setup("sell");
  rec.resolverLock = null;
  rec.resolverLockChecked = false;
  const mine = { lockId: rec.userLock, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n, sender: ICE_USER, recipient: ICE_RESOLVER, hashLock, state: "open", createdHeight: 500, closedHeight: null, expiryHeight: 4100, expiryFinal: false };
  const honest = relay("honest", { lock: mine, status: { height: 1000, finalizedHeight: 990 } });
  const liar = relay("liar", { lock: { ...mine, state: "refunded", closedHeight: 999 }, status: { height: 1000, finalizedHeight: 990 } });
  const m = createMarket({ ice: { genesisHash: "cd".repeat(32), hrp: "tice", minRelays: 2 }, evm: { chainId: 31337, escrow, fromBlock: 0, minConfirmations: 1 } }, { pool, evmPub, ice: honest, iceAll: [honest, liar] });

  honest.down = true;
  await advance(m, rec, {});
  assert.equal(rec.state, "refunded");
  assert.match(rec.next, /Your ROOT came back to you/);
  honest.down = false;
  await advance(m, rec, {});
  assert.equal(rec.state, "refunded", "terminal: no refund is ever offered for the lock that is still open");
});
