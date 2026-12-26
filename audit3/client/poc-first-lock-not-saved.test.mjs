// Purchase, the first lock. web/app.mjs `take` saves the record before takeQuote (quote: null) and
// again only after takeQuote returns, which is after the lock's receipt (lockIdOf waits up to
// 120 s). The facts that say a lock may be out (rec.quote, rec.attemptQuote, rec.userLockTx) are set
// in memory only. A reload or a closed tab after the user confirmed the lock in the wallet leaves a
// stored record with no quote: renderHistory lists only records with a quote, `advance` returns at
// once for a record without one, and the round-2 retry fix (R-10, attemptQuote) never sees it. The
// user's tokens sit in the escrow for 12 h with nothing on the page that shows them or refunds them;
// the resolver, which finds the lock on chain by its hash lock, locks the ROOT, which the user
// cannot claim from the page either.
//
// Run: node --test audit3/client/poc-first-lock-not-saved.test.mjs
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient } from "viem";
import { advance, takeQuote } from "../../src/client/swap.mjs";
import { ESCROW_ABI, NATIVE } from "../../src/evm.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { localEvm } from "../../test/helpers/evm.mjs";
import { ICE_RESOLVER, ICE_USER, ZERO, chain, newSecret, pageStore, recordingTransport } from "./_lib.mjs";

test("a reload while the purchase lock confirms loses the swap and its refund", { timeout: 60_000 }, async () => {
  const evm = await localEvm();
  const [, resolver, user] = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [5n * 10n ** 18n]]);
  const { secret, hashLock } = newSecret();
  const id = "ab".repeat(32);
  const quote = { requestId: id, resolverEvm: resolver, resolverIce: ICE_RESOLVER, tokenAmount: (10n ** 17n).toString(), validUntil: Math.floor(Date.now() / 1000) + 300, id: "33".repeat(32), pubkey: "44".repeat(32), risk: null };
  const rec = {
    v: 1, id, side: "buy", createdAt: 1, state: "quoted", secret, boardSecret: "11".repeat(32),
    request: { id, side: "buy", rootAmount: (10n ** 19n).toString(), userIce: ICE_USER, userEvm: user, token: NATIVE, escrow: escrow.address, evmChainId: 31337, iceGenesis: "cd".repeat(32), hashLock, expiresAt: 0, pubkey: "22".repeat(32) },
    quotes: [quote], problems: [], quote: null, userLock: null, resolverLock: null, claimTx: null, refundTx: null, notes: [],
  };
  let waiting = true; // stands in for the receipt wait (the block is not mined yet)
  const log = [];
  const evmPub = createPublicClient({ chain, pollingInterval: 20, transport: recordingTransport(evm.provider, log, async (args, p) => {
    if (waiting && args.method === "eth_getTransactionReceipt") { const r = await p.request(args); if (!r) throw new Error("Timed out while waiting for transaction (stand-in)"); return r; }
    return undefined;
  }) });
  const wallet = createWalletClient({ chain, transport: recordingTransport(evm.provider, []), account: user });
  const m = { market: { escrow: escrow.address, evmChainId: 31337 }, timing: DEFAULT_TIMING, evmPub, fromBlock: 0, pool: { publish: async () => [], query: async () => [] }, ice: {} };

  // app.mjs take(): save(rec), then takeQuote.
  const store = pageStore();
  await store.persist(rec);
  await evm.provider.request({ method: "evm_setAutomine", params: [false] });
  // `persist` is passed as a page would pass its save; takeQuote has no such option today (it is
  // ignored), and app.mjs saves only before and after the whole call.
  const err = await takeQuote(m, rec, quote, { evm: { pub: evmPub, wallet, account: wallet.account }, persist: store.persist }).then(() => null, (e) => e);
  assert.ok(err && rec.userLockTx, "the lock was sent; the page is still waiting for its receipt");
  // The user closes the tab (or reloads) here. The lock is mined a moment later.
  const saved = store.reload();
  await evm.provider.request({ method: "evm_mine", params: [] });
  waiting = false;
  const locks = await evmPub.getContractEvents({ address: escrow.address, abi: ESCROW_ABI, eventName: "Locked", args: { sender: user }, fromBlock: 0n });
  assert.equal(locks.length, 1, "the user's 0.1 ETH is locked for the resolver");

  assert.equal(saved.quote, null, "the stored record has no quote");
  assert.equal(saved.attemptQuote, undefined, "no attempt either (the R-10 retry cannot find the lock)");
  assert.equal(saved.userLockTx, undefined, "nor the lock transaction");
  const listed = [saved].filter((r) => r.quote); // renderHistory
  assert.equal(listed.length, 0, "the swap is not in the page's history");
  const after = await advance(m, saved, {});
  assert.equal(after.state, "quoted", "advance does nothing for it: no claim, no refund, ever");
});
