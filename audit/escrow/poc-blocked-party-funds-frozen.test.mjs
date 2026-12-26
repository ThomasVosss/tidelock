// PoC: a token-level block on the sender (USDC blocklist, or a pause) freezes an expired lock for
// good, and a block on the recipient stops a claim even when the secret is already public.
// The escrow has no way to pay either party anywhere else, so the funds sit in the escrow until
// the token issuer lifts the block. The assertions below describe the loss and pass on the current
// code; the last test states the missing guarantee and fails.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, HOUR, ZERO, newSecret, revertName } from "./lib.mjs";

let evm, A, escrow, blk;
const SENDER = 2, RECIPIENT = 3, ANYONE = 5;

beforeEach(async () => {
  evm = await auditEvm();
  A = evm.accounts;
  blk = await evm.deploy("BlocklistToken");
  escrow = await evm.deploy("SwapEscrow", [ZERO, [blk.address], [10n ** 12n]]);
  await blk.send(A[0], "mint", [A[SENDER], 10n ** 9n]);
  await blk.send(A[SENDER], "approve", [escrow.address, 2n ** 256n - 1n]);
});

async function openLock() {
  const s = newSecret();
  const expiry = BigInt(evm.now() + 3 * HOUR);
  const r = await escrow.send(A[SENDER], "lock", [blk.address, A[RECIPIENT], 10n ** 8n, s.hashLock, expiry]);
  assert.ok(r.ok);
  return { ...s, expiry, lockId: escrow.events(r.receipt)[0].args.lockId };
}

test("sender blocked after locking: once expired, nobody can ever move the funds", async () => {
  const l = await openLock();
  await blk.send(A[0], "setBlocked", [A[SENDER], true]); // issuer blocklists the sender (sanctions, compromise, court order)
  evm.setClock(Number(l.expiry));
  for (const who of [SENDER, RECIPIENT, ANYONE]) {
    const r = await escrow.send(A[who], "refund", [l.lockId]);
    assert.equal(r.ok, false);
    assert.equal(revertName(r.error), "TransferFailed");
    const c = await escrow.send(A[who], "claim", [l.lockId, l.secret]);
    assert.equal(revertName(c.error), "Expired");
  }
  evm.warp(365 * 24 * HOUR);
  assert.equal(revertName((await escrow.send(A[ANYONE], "refund", [l.lockId])).error), "TransferFailed");
  assert.equal((await escrow.read("getLock", [l.lockId])).state, 1); // still "Open" to every watcher, forever
  assert.equal(await blk.read("balanceOf", [escrow.address]), 10n ** 8n); // stuck in the escrow
});

test("recipient blocked: the secret is public (revealed on the other chain) but the claim cannot be redirected", async () => {
  const l = await openLock();
  // The counterparty already used the secret on IceRoot, so it is public. The recipient is blocked.
  await blk.send(A[0], "setBlocked", [A[RECIPIENT], true]);
  const r = await escrow.send(A[RECIPIENT], "claim", [l.lockId, l.secret]);
  assert.equal(revertName(r.error), "TransferFailed");
  // The recipient has no way to take the funds to another address; after expiry they go back to the
  // sender, who has by then also received the other leg of the swap.
  evm.setClock(Number(l.expiry));
  const before = await blk.read("balanceOf", [A[SENDER]]);
  assert.ok((await escrow.send(A[ANYONE], "refund", [l.lockId])).ok);
  assert.equal(await blk.read("balanceOf", [A[SENDER]]), before + 10n ** 8n);
});

test("GUARANTEE (fails on current code): an expired lock can always be returned to its sender's control", async () => {
  const l = await openLock();
  await blk.send(A[0], "setBlocked", [A[SENDER], true]);
  evm.setClock(Number(l.expiry));
  const r = await escrow.send(A[SENDER], "refund", [l.lockId]);
  assert.equal(r.ok, true, `refund reverted with ${revertName(r.error)} and there is no refund-to-address path`);
});
