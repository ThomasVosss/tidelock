// Native-coin edge cases: credit accounting over many receivers, re-entry from payees with full gas,
// forced ETH, msg.value with token locks, the 63/64 gas rule for claimTo / refundTo, and payees
// that keep a credit for ever.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, openLock, newSecret, revertName, precompile, HOUR, NATIVE, ZERO } from "./lib.mjs";

async function base() {
  const evm = await auditEvm();
  const A = evm.accounts;
  const t = await evm.deploy("AToken", [18]);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE, t.address], [10n ** 19n, 10n ** 24n]]);
  return { evm, A, t, escrow };
}

test("credits across 12 receivers: each credit is its own, sums match the escrow balance, each withdrawn once", async () => {
  const { evm, A, escrow } = await base();
  const rec = [];
  for (let i = 0; i < 12; i++) {
    const p = await evm.deploy("Party");
    await p.send(A[0], "setRejectEth", [true]);
    await p.send(A[0], "arm", [escrow.address, `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`]);
    rec.push(p);
  }
  let owed = 0n;
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < rec.length; i++) {
      const s = newSecret();
      const amt = BigInt(1000 * (i + 1) + round);
      const id = await openLock(evm, escrow, A[1 + (i % 3)], { recipient: rec[i].address, amount: amt, hashLock: s.hashLock });
      assert.ok((await escrow.send(A[9], "claim", [id, s.secret])).ok);
      owed += amt;
    }
  }
  assert.equal(await evm.balance(escrow.address), owed);
  for (let i = 0; i < rec.length; i++) {
    const want = BigInt(1000 * (i + 1)) * 2n + 1n;
    assert.equal(await escrow.read("nativeCredit", [rec[i].address]), want);
    assert.equal(revertName((await escrow.send(A[9], "pushNativeCredit", [rec[i].address])).error), "TransferFailed"); // it refuses ETH: push fails, credit kept
    assert.ok((await rec[i].send(A[0], "doWithdraw", [A[10 + (i % 5)]])).ok);
    assert.equal(revertName((await rec[i].send(A[0], "doWithdraw", [A[10]])).error), "ZeroAmount");
    owed -= want;
  }
  assert.equal(owed, 0n);
  assert.equal(await evm.balance(escrow.address), 0n);
});

test("push to a contract that re-enters lock, claim, claimTo, refund, refundTo, withdraw and push with full gas: all refused", async () => {
  const { evm, A, escrow } = await base();
  const victim = await evm.deploy("Party");
  await victim.send(A[0], "setRejectEth", [true]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: victim.address, amount: 10n ** 18n, hashLock: s.hashLock });
  assert.ok((await escrow.send(A[9], "claim", [id, s.secret])).ok); // credited
  const other = newSecret();
  const open = await openLock(evm, escrow, A[1], { recipient: victim.address, amount: 5n, hashLock: other.hashLock });
  await victim.send(A[0], "arm", [escrow.address, open, other.secret]);
  await victim.send(A[0], "setRejectEth", [false]); // now it accepts and attacks from receive()
  const r = await escrow.send(A[9], "pushNativeCredit", [victim.address]);
  assert.ok(r.ok);
  assert.equal(await victim.read("attempts"), 1n);
  assert.equal(await victim.read("successes"), 0n);
  assert.equal((await escrow.read("getLock", [open])).state, 1);
});

test("forced ETH (self-destruct) and donated tokens: surplus nobody can take, no effect on any lock or credit", async () => {
  const { evm, A, t, escrow } = await base();
  const sdp = await evm.deploy("SelfDestructPayee", [escrow.address]);
  assert.equal(revertName((await evm.send(A[1], escrow.address, "0x", 1n)).error), "empty revert"); // plain sends refused
  assert.ok((await evm.send(A[1], sdp.address, "0x", 10n ** 18n)).ok); // forced in
  await t.send(A[0], "mint", [escrow.address, 777n]);
  assert.equal(await evm.balance(escrow.address), 10n ** 18n);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 5n, hashLock: s.hashLock });
  assert.ok((await escrow.send(A[9], "claim", [id, s.secret])).ok);
  assert.equal(revertName((await escrow.send(A[1], "withdrawNativeCredit", [A[1]])).error), "ZeroAmount");
  assert.equal(await evm.balance(escrow.address), 10n ** 18n); // stays for good
  // A lock paying the self-destructing payee: paid, and the coin lands straight back in the escrow.
  const s2 = newSecret();
  const id2 = await openLock(evm, escrow, A[1], { recipient: sdp.address, amount: 9n, hashLock: s2.hashLock });
  const c = await escrow.send(A[9], "claim", [id2, s2.secret]);
  assert.deepEqual(escrow.events(c.receipt).map((e) => e.eventName), ["Claimed"]);
  assert.equal(await evm.balance(escrow.address), 10n ** 18n + 9n);
});

test("msg.value with a token lock is refused; ETH lock needs msg.value == amount", async () => {
  const { evm, A, t, escrow } = await base();
  await t.send(A[0], "mint", [A[1], 100n]);
  await t.send(A[1], "approve", [escrow.address, 100n]);
  const s = newSecret();
  const exp = BigInt(evm.now() + 3 * HOUR);
  assert.equal(revertName((await escrow.send(A[1], "lock", [t.address, A[2], 1n, s.hashLock, exp], 1n)).error), "UnexpectedTokenAmount");
  assert.equal(revertName((await escrow.send(A[1], "lock", [NATIVE, A[2], 2n, s.hashLock, exp], 1n)).error), "UnexpectedTokenAmount");
  assert.equal(revertName((await escrow.send(A[1], "lock", [NATIVE, A[2], 2n, s.hashLock, exp], 3n)).error), "UnexpectedTokenAmount");
});

test("held up: no gas limit makes claimTo or refundTo credit a light receiver instead of paying it (63/64 rule)", async () => {
  const { evm, A, escrow } = await base();
  const light = await evm.deploy("Party");
  await light.send(A[0], "arm", [escrow.address, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`]);
  let okTo = 0, okRefund = 0;
  for (let gas = 40_000n; gas <= 220_000n; gas += 3_000n) {
    for (const kind of ["claimTo", "refundTo"]) {
      const s = newSecret();
      const id = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 1n, hashLock: s.hashLock, expiry: evm.now() + 31 * 60 });
      if (kind === "refundTo") evm.warp(32 * 60);
      const r = kind === "claimTo" ? await escrow.send(A[2], "claimTo", [id, s.secret, light.address], 0n, gas) : await escrow.send(A[1], "refundTo", [id, light.address], 0n, gas);
      if (!r.ok) continue;
      kind === "claimTo" ? okTo++ : okRefund++;
      const names = escrow.events(r.receipt).map((e) => e.eventName);
      assert.ok(!names.includes("NativeCredited"), `${kind} credited at gas ${gas}`);
    }
  }
  assert.ok(okTo > 0 && okRefund > 0);
  assert.equal(await escrow.read("nativeCredit", [light.address]), 0n);
});

test("precompiles as recipients or payees: 0x01-0x08 and 0x0b burn the coin; 0x09 and 0x0a leave a credit nobody can ever move", async () => {
  const { evm, A, escrow } = await base();
  const out = {};
  for (let n = 1; n <= 11; n++) {
    const to = precompile(n);
    const s = newSecret();
    const id = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 7n, hashLock: s.hashLock });
    const r = await escrow.send(A[2], "claimTo", [id, s.secret, to]);
    assert.ok(r.ok, `claimTo ${to}: ${revertName(r.error)}`);
    const credit = await escrow.read("nativeCredit", [to]);
    const push = credit ? await escrow.send(A[9], "pushNativeCredit", [to], 0n, 2_000_000n) : null;
    out[n] = credit ? `credited, push ${push.ok ? "ok" : revertName(push.error)}` : "paid (burned)";
  }
  console.log(JSON.stringify(out));
  assert.equal(out[9], "credited, push TransferFailed");
  assert.equal(out[10], "credited, push TransferFailed");
  assert.equal(out[1], "paid (burned)");
});

test("withdrawNativeCredit(to) does not apply the payee checks: NATIVE marker accepted (coin burned)", async () => {
  const { evm, A, escrow } = await base();
  const p = await evm.deploy("Party");
  await p.send(A[0], "setRejectEth", [true]);
  await p.send(A[0], "arm", [escrow.address, `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { recipient: p.address, amount: 3n, hashLock: s.hashLock });
  await escrow.send(A[9], "claim", [id, s.secret]);
  assert.equal(revertName((await p.send(A[0], "doWithdraw", [escrow.address])).error), "TransferFailed");
  assert.ok((await p.send(A[0], "doWithdraw", [NATIVE])).ok);
  assert.equal(await evm.balance(NATIVE), 3n);
});
