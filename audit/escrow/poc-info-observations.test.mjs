// Informational PoCs: behaviour that is not a loss on its own but that integrators and watchers
// must know about.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, HOUR, NATIVE, ZERO, newSecret, revertName, sha } from "./lib.mjs";

test("the per-lock cap does not bound the amount at risk: any number of capped locks can be opened", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const cap = 10n ** 18n;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [cap]]);
  for (let i = 0; i < 25; i++) {
    const s = newSecret();
    assert.ok((await escrow.send(A[1], "lock", [NATIVE, A[2], cap, s.hashLock, BigInt(evm.now() + 3 * HOUR)], cap)).ok);
  }
  assert.equal(await evm.balance(escrow.address), 25n * cap);
});

test("a recipient that returns a large blob makes claim cost ~2x more gas for whoever submits it (bounded)", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const bomb = await evm.deploy("ReturnBomb");
  const gasOf = async (to) => {
    const s = newSecret();
    const r = await escrow.send(A[1], "lock", [NATIVE, to, 10n ** 18n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 10n ** 18n);
    const id = escrow.events(r.receipt)[0].args.lockId;
    const c = await escrow.send(A[5], "claim", [id, s.secret]);
    assert.ok(c.ok);
    return BigInt(c.receipt.gasUsed);
  };
  const normal = await gasOf(A[3]);
  const bombed = await gasOf(bomb.address);
  console.log(`claim gas: EOA ${normal}, return-bomb receiver ${bombed}`);
  assert.ok(bombed > normal + 50_000n);
  assert.ok(bombed < 400_000n); // bounded by the 50k forwarded gas: not a freeze
});

test("an oracle answering a non-bool word reverts lock with empty data, not ScreeningUnavailable", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const oracle = await evm.deploy("GarbageOracle");
  const escrow = await evm.deploy("SwapEscrow", [oracle.address, [NATIVE], [10n ** 19n]]);
  await oracle.send(A[0], "setAnswer", [2n]);
  const s = newSecret();
  const r = await escrow.send(A[1], "lock", [NATIVE, A[2], 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 1n);
  assert.equal(r.ok, false); // fail-closed holds
  assert.equal(revertName(r.error), "empty revert");
});

test("hash locks are not unique: anyone can open locks with someone else's hash lock and any terms", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const s = newSecret();
  const real = await escrow.send(A[2], "lock", [NATIVE, A[3], 10n ** 18n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 10n ** 18n);
  const decoy = await escrow.send(A[6], "lock", [NATIVE, A[3], 1n, s.hashLock, BigInt(evm.now() + 31 * 60)], 1n);
  assert.ok(real.ok && decoy.ok);
  // A watcher that finds "the lock for me with hash H" without checking sender, amount and expiry
  // through getLock(lockId) can be pointed at the decoy. The project's client and resolver do check.
  const ids = [real, decoy].map((r) => escrow.events(r.receipt)[0].args.lockId);
  const [a, b] = await Promise.all(ids.map((id) => escrow.read("getLock", [id])));
  assert.equal(a.hashLock, b.hashLock);
  assert.notEqual(a.amount, b.amount);
  // Once one is claimed, the secret is public and every other lock with H is claimable by anyone
  // (still paying its own recipient).
  assert.ok((await escrow.send(A[9], "claim", [ids[1], s.secret])).ok);
  assert.equal(sha(await escrow.read("secretOf", [ids[1]])), s.hashLock);
});

test("recipient may be the NATIVE sentinel, the token contract, or a precompile: funds are burned", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  for (const to of [NATIVE, "0x0000000000000000000000000000000000000004"]) {
    const s = newSecret();
    const r = await escrow.send(A[1], "lock", [NATIVE, to, 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 1n);
    assert.ok(r.ok, revertName(r.error));
  }
});

test("held up: a submitter choosing the gas limit cannot push a light receiver into the credit path (63/64 rule)", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const light = await evm.deploy("Reenterer"); // receive() does a few calls and accepts
  await light.send(A[0], "arm", [escrow.address, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`, NATIVE]);
  let succeeded = 0;
  for (let gas = 40_000n; gas <= 200_000n; gas += 1_000n) {
    const s = newSecret();
    const r = await escrow.send(A[1], "lock", [NATIVE, light.address, 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 1n);
    const id = escrow.events(r.receipt)[0].args.lockId;
    const c = await escrow.send(A[5], "claim", [id, s.secret], 0n, gas);
    if (!c.ok) continue;
    succeeded++;
    assert.deepEqual(escrow.events(c.receipt).map((e) => e.eventName), ["Claimed"], `credited at gas ${gas}`);
  }
  assert.ok(succeeded > 0);
  assert.equal(await escrow.read("nativeCredit", [light.address]), 0n);
});
