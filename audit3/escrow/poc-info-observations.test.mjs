// Informational PoCs for the third review (see findings.md, I-items).
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, openLock, newSecret, revertName, HOUR, NATIVE, ZERO } from "./lib.mjs";

test("the constructor accepts an oracle whose answer lock() will never accept: the escrow is born unusable", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const oracle = await evm.deploy("GarbageOracle");
  await oracle.send(A[0], "setAnswer", [2n]); // 32 bytes, not 0 or 1
  const escrow = await evm.deploy("SwapEscrow", [oracle.address, [NATIVE], [10n ** 19n]]); // accepted
  const s = newSecret();
  const r = await escrow.send(A[1], "lock", [NATIVE, A[2], 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 1n);
  assert.equal(revertName(r.error), "ScreeningUnavailable"); // every lock, for good: nothing can be changed
  // Same for an oracle that lists address(0) or everyone: the deployment check ignores the answer.
  await oracle.send(A[0], "setAnswer", [1n]);
  const e2 = await evm.deploy("SwapEscrow", [oracle.address, [NATIVE], [10n ** 19n]]);
  assert.equal(revertName((await e2.send(A[1], "lock", [NATIVE, A[2], 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 1n)).error), "Screened");
});

test("a pending claimTo can be front-run with claim(): the recipient is paid at its own address (ETH: credited)", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const rec = await evm.deploy("Party");
  await rec.send(A[0], "setRejectEth", [true]);
  await rec.send(A[0], "arm", [escrow.address, `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: rec.address, amount: 10n ** 18n, hashLock: s.hashLock });
  // The recipient's claimTo(id, secret, A[5]) is in the mempool; an observer copies the secret first.
  const front = await escrow.send(A[9], "claim", [id, s.secret]);
  assert.deepEqual(escrow.events(front.receipt).map((e) => e.eventName), ["NativeCredited", "Claimed"]);
  assert.equal(revertName((await rec.send(A[0], "doClaimTo", [id, s.secret, A[5]])).error), "NotOpen");
  // No loss: the recipient withdraws its credit wherever it wanted the coin to go, one transaction later.
  assert.ok((await rec.send(A[0], "doWithdraw", [A[5]])).ok);
});
