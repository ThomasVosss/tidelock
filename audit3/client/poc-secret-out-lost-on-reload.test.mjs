// What the page saves before and after a claim.
//
// Sale (Ethereum claim): `secretOut` is saved before the wallet is asked, but the two facts that
// say a claim really left (`claimTx` and `secretSentBefore`) are set only after the wallet returns
// and are saved only when the whole tick ends, after the receipt wait (up to 180 s; when that wait
// times out the tick throws and saves nothing). A reload in that window keeps `secretOut` true but
// forgets that a claim was broadcast. On the next try, one refusal in the wallet (the user sees a
// second claim prompt for a claim already pending and rejects it) sets `secretOut` back to false:
// the 1-hour reveal margin returns, the page offers the "keep it private" backup, and once less than
// an hour is left it says "too little time ... wait for the refund", while the first claim, secret
// included, sits in the mempool.
//
// Purchase (IceRoot claim with the tab's key): `iceClaim` never calls act.persist; `secretOut` is
// set only after the signer returns, in memory. A reload while the claim is being submitted (it
// waits for every relay, up to 15 s each) leaves a record that says the secret is private.
//
// Run: node --test audit3/client/poc-secret-out-lost-on-reload.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate } from "../../src/client/swap.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { ICE_RESOLVER, ICE_USER, ROOT_ASSET_ID, newSecret, pageStore, sellAtClaim, until } from "./_lib.mjs";

test("sale: a reload during the receipt wait, then one refusal, makes a broadcast secret 'private' again", { timeout: 120_000 }, async () => {
  const s = await sellAtClaim();
  const { evm, rec, secret } = s;
  // viem's 180 s receipt wait is stood in by an error from the receipt call while the claim is pending.
  const rpcHook = async (args, provider) => {
    if (args.method !== "eth_getTransactionReceipt") return undefined;
    const r = await provider.request(args);
    if (!r) throw new Error("Timed out while waiting for transaction (stand-in)");
    return r;
  };
  const c = s.mkClients({ rpcHook });
  const m = s.market(c.evmPub);
  const store = pageStore();

  // The claim is sent and waits in the mempool (fee too low for now, or a busy chain).
  await evm.provider.request({ method: "evm_setAutomine", params: [false] });
  const waited = await advance(m, rec, { ...c.act, persist: store.persist }).then(() => null, (e) => e); // the tab that is then reloaded
  assert.ok(waited, "the receipt wait ends in an error: the tick saves nothing");
  const broadcast = rec.claimTx;
  const seen = await evm.provider.request({ method: "eth_getTransactionByHash", params: [broadcast] });
  assert.ok(seen && seen.blockNumber == null && seen.input.includes(secret), "the first claim, with the secret, is in the public mempool");
  // It never lands (its fee stays too low until the node drops it).
  await evm.provider.request({ method: "hardhat_dropTransaction", params: [broadcast] });
  await evm.provider.request({ method: "evm_setAutomine", params: [true] });
  // The user reloads the tab while the page waits for the receipt.
  const reloaded = store.reload();
  assert.equal(reloaded.secretOut, true, "saved: secretOut");
  assert.equal(reloaded.claimTx ?? null, null, "not saved: the claim's hash");
  assert.equal(reloaded.secretSentBefore, undefined, "not saved: that a claim was broadcast");

  // After the reload the page asks for the claim again (same nonce, higher fee); the user, who
  // already confirmed one claim, rejects this prompt.
  const refuse = async (args) => {
    if (args.method === "eth_sendTransaction") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    return undefined;
  };
  const c2 = s.mkClients({ walletSendHook: refuse });
  const m2 = s.market(c2.evmPub);
  await advance(m2, reloaded, { ...c2.act, persist: store.persist });
  assert.equal(reloaded.secretOut, false, "the refusal puts secretOut back to false");
  assert.equal(secretStillPrivate(reloaded), true, "the page now treats the secret as private (and offers the private backup)");

  // Later, with less than the reveal margin left, the page refuses to claim and points to the refund.
  await evm.warp(3 * 3600 - DEFAULT_TIMING.revealMarginSeconds + 60);
  await advance(m2, reloaded, {});
  assert.match(reloaded.next, /too little time left to claim safely: wait for the refund/);
  console.log(`after reload + one refusal: state ${reloaded.state}; "${reloaded.next.slice(0, 90)}"`);
});

test("purchase: the IceRoot claim is never saved before it is submitted", { timeout: 30_000 }, async () => {
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const rec = {
    v: 1, id, side: "buy", state: "resolver_locked", secret, boardSecret: "11".repeat(32), iceMode: "key",
    request: { id, side: "buy", rootAmount: "1000", userIce: ICE_USER, userEvm: "0x" + "1".repeat(40), token: "0x" + "e".repeat(40), escrow: "0x" + "2".repeat(40), evmChainId: 31337, iceGenesis: "cd".repeat(32), hashLock },
    quote: { resolverEvm: "0x" + "3".repeat(40), resolverIce: ICE_RESOLVER, tokenAmount: "5", validUntil: 0, id: "33".repeat(32), pubkey: "44".repeat(32) },
    userLock: "55".repeat(32), resolverLock: "66".repeat(32), resolverLockChecked: true, notes: [],
  };
  const lock = { lockId: rec.resolverLock, kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n, sender: ICE_RESOLVER, recipient: ICE_USER, hashLock, state: "open", createdHeight: 10, expiryHeight: 2000, expiryFinal: false };
  const tip = { height: 1000, finalizedHeight: 990 };
  const evmLock = { state: 1, expiry: Math.floor(Date.now() / 1000) + 8 * 3600 };
  const m = {
    market: { escrow: rec.request.escrow }, timing: DEFAULT_TIMING, fromBlock: 0, minConfirmations: 1,
    evmPub: { readContract: async () => ({ ...evmLock, state: 1 }), getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }) },
    iceLock: async () => lock, iceStatus: async () => tip, iceLockAny: async () => lock, iceStatusAny: async () => tip,
    ice: { lock: async () => lock }, pool: { query: async () => [] },
  };
  const store = pageStore();
  await store.persist(rec); // the page saved the record on its last tick
  const relayGot = [];
  // The tab's key signer: the claim bytes (with the secret) reach a relay; the page then waits for
  // the other relays (up to 15 s each), and the user reloads meanwhile.
  const iceSigner = { claim: async ({ secret: s2 }) => { relayGot.push(s2); await new Promise(() => {}); } };
  advance(m, rec, { iceSigner, persist: store.persist });
  await until(() => relayGot.length, 5000, "the claim at the relay");
  const reloaded = store.reload();
  assert.equal(relayGot[0], secret, "the relay holds the secret");
  assert.ok(!reloaded.secretOut, "the saved record still says the secret never left");
  assert.equal(secretStillPrivate(reloaded), true);
  // After the reload, with fewer than 450 blocks left, the page will not claim again.
  lock.expiryHeight = tip.height + DEFAULT_TIMING.finalityMarginBlocks - 10;
  await advance(m, reloaded, {});
  assert.ok(!["ready_to_claim", "claiming"].includes(reloaded.state), "no claim is offered or sent again");
  console.log(`purchase after reload: state ${reloaded.state}; "${reloaded.next.slice(0, 100)}"`);
});
