// MEDIUM (regression: the U-4 guard is bypassed by the new 404 fallback of model patch 02).
// advanceSell now resets rec.iceDegraded = false and, when the agreed read returns null (any relay
// answers 404 for the user's lock: one that is a few blocks behind, or one that lies), reads the
// lock again from ANY relay. That read does not set iceDegraded, so the guard added for U-4
// ("a terminal state is taken only from every relay's agreed read") does not apply to it: one relay
// that says "refunded" ends the swap as refunded (terminal) while the user's ROOT lock is open.
//
// The same read can also make the sale "completed" on one relay's "claimed" (harmless for the user,
// who was paid, but the comment above says it cannot happen).
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, createMarket } from "../../src/client/swap.mjs";
import { ICE_RESOLVER, ICE_USER, ROOT_ASSET_ID, newSecret } from "../../audit3/client/_lib.mjs";

const nowS = () => Math.floor(Date.now() / 1000);
const relay = (name, lock, status) => ({ name, lock: async () => (typeof lock === "function" ? lock() : lock), status: async () => status });

function sale() {
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const escrow = "0x" + "2".repeat(40);
  const rec = {
    v: 1, id, side: "sell", state: "user_locked", secret, boardSecret: "11".repeat(32), iceMode: "key",
    request: { id, side: "sell", rootAmount: "1000", userIce: ICE_USER, userEvm: "0x" + "1".repeat(40), token: "0x" + "e".repeat(40), escrow, evmChainId: 31337, iceGenesis: "cd".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "3".repeat(40), resolverIce: ICE_RESOLVER, tokenAmount: "5", validUntil: 0, id: "33".repeat(32), pubkey: "44".repeat(32) },
    userLock: "55".repeat(32), resolverLock: null, resolverLockChecked: false, notes: [],
  };
  const pool = { subscribe: () => () => {}, query: async () => [], publish: async () => [] };
  const evmPub = { readContract: async () => ({ state: 0 }), getBlock: async () => ({ timestamp: BigInt(nowS()), baseFeePerGas: 1n }), getContractEvents: async () => [], getBlockNumber: async () => 100n };
  const mine = { lockId: rec.userLock, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n, sender: ICE_USER, recipient: ICE_RESOLVER, hashLock, state: "open", createdHeight: 995, closedHeight: null, expiryHeight: 4600, expiryFinal: false };
  return { rec, pool, evmPub, escrow, mine };
}

test("sale: a relay that has not seen the lock yet plus one that says 'refunded' end the swap as refunded", async () => {
  const { rec, pool, evmPub, escrow, mine } = sale();
  let behind = true; // the honest relay is a few blocks behind: 404 for the lock just made
  const honest = relay("honest", () => (behind ? null : mine), { height: 998, finalizedHeight: 990 });
  const liar = relay("liar", { ...mine, state: "refunded", closedHeight: 999 }, { height: 1000, finalizedHeight: 990 });
  const m = createMarket({ ice: { genesisHash: "cd".repeat(32), hrp: "tice", minRelays: 2 }, evm: { chainId: 31337, escrow, fromBlock: 0, minConfirmations: 1 } }, { pool, evmPub, ice: honest, iceAll: [honest, liar] });

  await advance(m, rec, {});
  assert.equal(rec.iceDegraded, false, "the read is not marked degraded");
  assert.equal(rec.state, "refunded", "one relay's word made the sale refunded");
  assert.match(rec.next, /Your ROOT came back to you/);

  behind = false; // the honest relay catches up and shows the lock open
  await advance(m, rec, {});
  assert.equal(rec.state, "refunded", "terminal: the page never looks at the swap again; no refund is offered for the open lock");
});
