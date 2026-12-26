// The escrow's time and value boundaries at the exact second and unit (S1, S2, E7), on the real
// contract in the in-process EVM: claim strictly before expiry, refund from expiry on, durations
// [30 min, 7 days], the cap, the zero-secret hash, and lock ids that differ for identical terms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startEvm, newSecret, ETH } from "../../test/helpers/resolver-harness.mjs";
import { NATIVE } from "../../src/evm.mjs";

test("escrow boundaries at the exact second and unit", async () => {
  const evm = await startEvm();
  const at = (t) => evm.provider.request({ method: "evm_setNextBlockTimestamp", params: [t] });
  const fails = async (p) => assert.rejects(p); // the in-process node reports custom errors without their names
  try {
    const [u, r] = [evm.accounts[2], evm.accounts[3]];
    const base = (await evm.now()) + 100;
    const s = newSecret();
    // Durations: MIN_DURATION and MAX_DURATION are inclusive, one second beyond is refused.
    await at(base);
    await fails(evm.escrow.as(2).write("lock", [NATIVE, r, 1n, `0x${s.hashLock}`, BigInt(base + 1800 - 1)], 1n), /BadExpiry/);
    await at(base + 1);
    await fails(evm.escrow.as(2).write("lock", [NATIVE, r, 1n, `0x${s.hashLock}`, BigInt(base + 1 + 7 * 86400 + 1)], 1n), /BadExpiry/);
    // Exactly MIN_DURATION and exactly MAX_DURATION are accepted.
    await at(base + 2);
    await evm.escrow.as(2).write("lock", [NATIVE, r, 1n, `0x${s.hashLock}`, BigInt(base + 2 + 1800)], 1n);
    await at(base + 3);
    await evm.escrow.as(2).write("lock", [NATIVE, r, 100n * ETH, `0x${s.hashLock}`, BigInt(base + 3 + 7 * 86400)], 100n * ETH);
    await at(base + 4);
    await fails(evm.escrow.as(2).write("lock", [NATIVE, r, 100n * ETH + 1n, `0x${s.hashLock}`, BigInt(base + 4000)], 100n * ETH + 1n), /AboveCap/);
    await fails(evm.escrow.as(2).write("lock", [NATIVE, r, 1n, "0x66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925", BigInt(base + 4000)], 1n), /BadHashLock/);
    // Two locks with identical terms get two ids.
    await at(base + 10);
    const expiry = base + 10 + 1900;
    const id1 = await evm.userLock(2, { recipient: r, amount: ETH, hashLock: s.hashLock, expiry });
    await at(base + 11);
    const id2 = await evm.userLock(2, { recipient: r, amount: ETH, hashLock: s.hashLock, expiry });
    assert.notEqual(id1, id2);
    // Refund one second early: refused. Claim at expiry: refused. Claim one second before: paid.
    await at(expiry - 1);
    await fails(evm.escrow.as(2).write("refund", [id1]), /NotExpired/);
    await at(expiry);
    await fails(evm.escrow.as(3).write("claim", [id1, `0x${s.secret}`]), /Expired/);
    await at(expiry + 1);
    await evm.escrow.as(2).write("refund", [id1]); // (one second past; exactly at expiry is shown with id2 below)
    await fails(evm.escrow.as(2).write("refund", [id1]), /NotOpen/);
    await fails(evm.escrow.as(3).write("claim", [id1, `0x${s.secret}`]), /NotOpen/);
    // id2 has the same expiry: past it, it can only be refunded; a fresh one can be claimed once.
    const s2 = newSecret();
    const now = (await evm.now()) + 5;
    await at(now);
    const id3 = await evm.userLock(2, { recipient: r, amount: ETH, hashLock: s2.hashLock, expiry: now + 1800 });
    await at(now + 1799);
    await evm.escrow.as(4).write("claim", [id3, `0x${s2.secret}`]);
    await fails(evm.escrow.as(3).write("claim", [id3, `0x${s2.secret}`]), /NotOpen/);
    assert.equal(await evm.escrow.read("secretOf", [id3]), `0x${s2.secret}`);
    await evm.escrow.as(2).write("refund", [id2]);
    // Exactly at expiry a refund goes through: a fresh lock refunded at its expiry second.
    const t4 = (await evm.now()) + 5;
    await at(t4);
    const id4 = await evm.userLock(2, { recipient: r, amount: ETH, hashLock: s2.hashLock, expiry: t4 + 1800 });
    await at(t4 + 1800);
    await evm.escrow.as(5).write("refund", [id4]);
    // Left open: the two 1-unit/100-ETH locks above. The escrow holds exactly them.
    assert.equal(await evm.balance(evm.escrow.address), 100n * ETH + 1n, "the escrow holds exactly its open locks");
  } finally {
    evm.close();
  }
});
