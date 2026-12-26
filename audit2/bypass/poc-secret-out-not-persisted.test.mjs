// LOW: rec.secretOut, the flag that makes the client resend a claim whatever the margins say, lives
// only in memory until advance() returns. advanceSell sets it, then waits for the wallet and for
// the receipt (seconds to minutes) before web/app.mjs saves the record; if advance throws, the
// app's tick() does not save at all. Likewise the backup file is offered only while the secret is
// private, so a restored backup never has secretOut. A tab closed (or a browser crash, or a backup
// restored) after the claim was broadcast but before it was mined reloads a record that says the
// secret is private. If that claim is then dropped or replaced and less than revealMarginSeconds
// (45 min) is left, the client refuses to claim ("too little time left") and offers a refund
// instead, while the secret is public: the resolver lets its token lock expire, refunds it, and
// claims the user's ROOT with the leaked secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate, takeQuote } from "../../src/client/swap.mjs";
import { ESCROW_ABI } from "../../src/evm.mjs";
import { with0x } from "../../src/protocol.mjs";
import { FakeRelay, RESOLVER, USER, USER_ICE, RESOLVER_ICE, evmSetup, fakePool, iceLock, jsonRpcAccount, market, swapRecord } from "../../audit/resolver-vs-user/helpers.mjs";
import { decodeEventLog } from "viem";

test("SELL: a reload after a broadcast claim forgets that the secret is out and stops claiming", async () => {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const relays = [new FakeRelay("r0", { tip: { height: 2000, finalizedHeight: 1990 }, locks }), new FakeRelay("r1", { tip: { height: 2000, finalizedHeight: 1990 }, locks })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote, lockedMsg } = swapRecord({ side: "sell", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  const userLock = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 1500, expiryHeight: 1500 + 3600 });
  locks[userLock.lockId] = userLock;
  await takeQuote(m, rec, quote, { iceSigner: { lock: async () => userLock.lockId } });

  // The resolver's token lock: correct in every way, 50 minutes left.
  const now = Number((await evm.pub.getBlock()).timestamp);
  const h = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "lock", args: [usdc.address, A[USER], BigInt(quote.tokenAmount), with0x(rec.request.hashLock), BigInt(now + 50 * 60)] });
  const rc = await evm.pub.waitForTransactionReceipt({ hash: h });
  const tokLock = rc.logs.map((l) => { try { return decodeEventLog({ abi: ESCROW_ABI, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === "Locked").args.lockId;
  pool.locked = [lockedMsg(tokLock)];

  const stored = structuredClone(rec); // what localStorage holds: saved after the last tick

  // The user presses Claim: the transaction is signed and broadcast (the secret is in its calldata),
  // then the tab closes before the receipt. The transaction is later dropped (replaced, low fee).
  const leaked = [];
  const closingWallet = { writeContract: async (call) => { leaked.push(call.args[1]); throw new Error("tab closed"); } };
  await assert.rejects(advance(m, rec, { evm: { pub: evm.pub, wallet: closingWallet, account: jsonRpcAccount(A[USER]) } }));
  assert.equal(rec.secretOut, true, "in memory the secret is out...");
  assert.equal(leaked[0], with0x(rec.secret), "...and it was broadcast");

  // Ten minutes later the user reopens the page: the stored record comes back.
  await evm.warp(10 * 60);
  const reloaded = structuredClone(stored);
  assert.equal(reloaded.secretOut, undefined, "the stored record does not know");
  assert.equal(secretStillPrivate(reloaded), true, "the page offers the 'secret still private' backup again");
  const realAct = { pub: evm.pub, wallet: evm.wallet(USER), account: jsonRpcAccount(A[USER]) };
  await advance(m, reloaded, { evm: realAct });
  assert.equal(reloaded.claimTx, null, "no claim is sent although the lock is open and claimable");
  assert.match(reloaded.next, /too little time left/);
  // The token lock is still open and the claim would succeed right now.
  await evm.pub.simulateContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "claim", args: [tokLock, with0x(rec.secret)], account: A[USER] });

  // It stays so until the lock expires; then the resolver refunds it (and claims the ROOT with the leak).
  await evm.warp(39 * 60);
  await advance(m, reloaded, { evm: realAct });
  assert.equal(reloaded.claimTx, null);
  await evm.warp(2 * 60);
  await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "refund", args: [tokLock] });
  const l = await evm.pub.readContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "getLock", args: [tokLock] });
  assert.equal(Number(l.state), 3, "the resolver took its tokens back; the leaked secret opens the user's ROOT lock");
});
