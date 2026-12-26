// PoC: the fee-on-transfer check runs only when funds come in. A listed token whose behaviour
// changes after a lock (an upgradeable token adding a transfer fee, as USDT's basisPointsRate
// allows; a rebasing or slashable token) breaks two guarantees:
//   - the recipient receives less than getLock().amount / Locked.amount, and no event says so;
//   - with a balance that shrinks, the escrow becomes insolvent: the first claims are paid in full
//     and the last lock can be neither claimed nor refunded (frozen).
// Today's deployment lists only ETH and Circle USDC (an upgradeable proxy), so this is a listing
// assumption the contract cannot enforce.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, HOUR, ZERO, newSecret, revertName } from "./lib.mjs";

async function setup(tokenName) {
  const evm = await auditEvm();
  const A = evm.accounts;
  const tok = await evm.deploy(tokenName);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [tok.address], [10n ** 30n]]);
  for (const i of [2, 4]) {
    await tok.send(A[0], "mint", [A[i], 10n ** 24n]);
    await tok.send(A[i], "approve", [escrow.address, 2n ** 256n - 1n]);
  }
  const open = async (from, to, amount) => {
    const s = newSecret();
    const expiry = BigInt(evm.now() + 3 * HOUR);
    const r = await escrow.send(A[from], "lock", [tok.address, A[to], amount, s.hashLock, expiry]);
    assert.ok(r.ok, revertName(r.error));
    const ev = escrow.events(r.receipt)[0];
    return { ...s, expiry, lockId: ev.args.lockId, eventAmount: ev.args.amount };
  };
  return { evm, A, tok, escrow, open };
}

test("fee switched on after lock: the recipient is paid less than the lock says", async () => {
  const { A, tok, escrow, open } = await setup("FeeSwitchToken");
  const l = await open(2, 3, 1_000_000_000n);
  await tok.send(A[0], "setFee", [100n]); // 1 %
  const c = await escrow.send(A[5], "claim", [l.lockId, l.secret]);
  assert.ok(c.ok);
  const lock = await escrow.read("getLock", [l.lockId]);
  assert.equal(lock.amount, 1_000_000_000n);
  assert.equal(l.eventAmount, 1_000_000_000n);
  assert.equal(await tok.read("balanceOf", [A[3]]), 990_000_000n); // 1 % short; Claimed carries no amount
  assert.deepEqual(escrow.events(c.receipt).map((e) => e.eventName), ["Claimed"]);
});

test("negative rebase: first claim is paid in full, the last lock is frozen (neither claim nor refund)", async () => {
  const { evm, A, tok, escrow, open } = await setup("RebasingToken");
  const a = await open(2, 3, 10n ** 21n);
  const b = await open(4, 5, 10n ** 21n);
  await tok.send(A[0], "setIndex", [8n * 10n ** 17n]); // -20 %
  assert.equal(await tok.read("balanceOf", [escrow.address]), 16n * 10n ** 20n); // 1600 for 2000 owed
  assert.ok((await escrow.send(A[3], "claim", [a.lockId, a.secret])).ok); // gets the full 1000
  assert.equal(await tok.read("balanceOf", [A[3]]), 10n ** 21n);
  const c = await escrow.send(A[5], "claim", [b.lockId, b.secret]);
  assert.equal(c.ok, false); // 600 left for a 1000 lock
  evm.setClock(Number(b.expiry));
  const r = await escrow.send(A[4], "refund", [b.lockId]);
  assert.equal(r.ok, false);
  assert.equal((await escrow.read("getLock", [b.lockId])).state, 1); // reported Open forever
  // Also: a positive rebase leaves the surplus in the escrow with no way out.
});
