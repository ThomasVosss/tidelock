// MEDIUM: on a BUY, web/app.mjs take() treats any error from takeQuote() as "nothing was locked"
// when rec.userLockTx is unset, clears rec.quote and lets the user press Take again. But
// takeQuote() sets rec.userLockTx only after writeContract() returns, so a wallet or RPC error that
// comes after the transaction was broadcast (a dropped answer, a wallet that times out while the
// transaction is already in the pool) leaves a real token lock behind and the same record, with
// the same secret and hash lock, takes the quote again. Two token locks for the resolver now carry
// one hash lock. The client only follows the second one. When the user claims the ROOT, the secret
// opens both: the resolver (or anyone, for the resolver) claims both token locks. The user pays
// twice for one ROOT lock.
//
// web/app.mjs take() catch block (`if (!rec.userLock && !rec.userLockTx && (rec.side === "buy" ...`),
// src/client/swap.mjs takeQuote() (rec.userLockTx set after the await).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { advance, takeQuote } from "../../src/client/swap.mjs";
import { ESCROW_ABI } from "../../src/evm.mjs";
import { with0x } from "../../src/protocol.mjs";
import { FakeRelay, RESOLVER, USER, evmSetup, fakePool, iceLock, jsonRpcAccount, market, swapRecord } from "../../audit/resolver-vs-user/helpers.mjs";

test("the app's catch block is as described", () => {
  const app = readFileSync(new URL("../../web/app.mjs", import.meta.url), "utf8");
  assert.match(app, /if \(!rec\.userLock && !rec\.userLockTx && \(rec\.side === "buy" \|\| iceMode === "key"\)\) \{\s*rec\.quote = null;/);
});

test("BUY: an error after broadcast, then Take again: one secret opens two token locks", async () => {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const tip = { height: 5000, finalizedHeight: 4995 };
  const relays = [new FakeRelay("r0", { tip, locks }), new FakeRelay("r1", { tip, locks })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote, lockedMsg } = swapRecord({ side: "buy", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  const before = await usdc.read("balanceOf", [A[USER]]);

  // The wallet sends the lock, then reports an error (the answer was lost).
  const real = evm.wallet(USER);
  let first = true;
  const flaky = { writeContract: async (c) => { const h = await real.writeContract(c); if (first) { first = false; throw new Error("request timed out"); } return h; } };
  const act = { pub: evm.pub, wallet: flaky, account: jsonRpcAccount(A[USER]) };
  await assert.rejects(takeQuote(m, rec, quote, { evm: act }));
  // web/app.mjs take() catch: nothing recorded -> the quote can be taken again.
  assert.ok(!rec.userLock && !rec.userLockTx);
  rec.quote = null;
  rec.state = "quoted";
  await takeQuote(m, rec, quote, { evm: act }); // the user presses Take again (same record, same secret)

  const logs = await evm.pub.getContractEvents({ address: escrow.address, abi: ESCROW_ABI, eventName: "Locked", args: { sender: A[USER], recipient: A[RESOLVER] }, fromBlock: 0n });
  assert.equal(logs.length, 2, "two token locks");
  assert.equal(logs[0].args.hashLock, logs[1].args.hashLock, "with one hash lock");

  // The resolver locks ROOT once; the user claims it (the secret goes out); the resolver claims both.
  const rootLock = iceLock({ hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 4990, expiryHeight: 4990 + 1350 });
  locks[rootLock.lockId] = rootLock;
  pool.locked = [lockedMsg(rootLock.lockId)];
  const seen = [];
  await advance(m, rec, { iceSigner: { claim: async ({ secret }) => (seen.push(secret), "claim-1"), refund: async () => "r" } });
  assert.equal(seen.length, 1);
  Object.assign(rootLock, { state: "claimed", secret: seen[0], closedHeight: 4994 });
  for (const l of logs) await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "claim", args: [l.args.lockId, with0x(seen[0])] });

  await advance(m, rec, {});
  assert.equal(rec.state, "completed", `app: ${rec.next}`);
  const paid = before - (await usdc.read("balanceOf", [A[USER]]));
  assert.equal(paid, 2n * BigInt(quote.tokenAmount), "the user paid twice for one ROOT lock");
});
