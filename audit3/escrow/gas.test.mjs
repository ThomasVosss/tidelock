// Gas per function, typical and worst case, and how much a hostile recipient or sender can make a
// third-party submitter pay. Printed as a table; the bounds asserted are the ones that matter for
// someone who submits claims or refunds for others (a watcher, a relayer, the counterparty).
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, openLock, newSecret, HOUR, NATIVE, ZERO, ZERO32 } from "./lib.mjs";

test("gas per function and the worst a payee can make a submitter pay", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const oracle = await evm.deploy("MockSanctions");
  const tok = await evm.deploy("MockToken", ["T", "T", 6]);
  const escrow = await evm.deploy("SwapEscrow", [oracle.address, [NATIVE, tok.address], [10n ** 19n, 10n ** 15n]]);
  const plain = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  await tok.send(A[0], "mint", [A[1], 10n ** 12n]);
  await tok.send(A[1], "approve", [escrow.address, 2n ** 256n - 1n]);
  const rejecter = await evm.deploy("EthRejecter");
  const burner = await evm.deploy("EthRejecter");
  await burner.send(A[0], "setBurn", [true]);
  const bomb = await evm.deploy("ReturnBomb");
  const heavy = await evm.deploy("HeavyReceiver");
  const rows = [];
  const g = (r) => { assert.ok(r.ok); return BigInt(r.receipt.gasUsed); };
  const row = (fn, kase, gas) => rows.push({ fn, case: kase, gas: Number(gas) });

  const lockOn = async (e, from, opts) => {
    const s = newSecret();
    const v = (opts.token ?? NATIVE) === NATIVE ? opts.amount : 0n;
    const r = await e.send(from, "lock", [opts.token ?? NATIVE, opts.recipient, opts.amount, s.hashLock, BigInt(evm.now() + (opts.hours ?? 3) * HOUR)], v);
    return { ...s, r, id: e.events(r.receipt)[0].args.lockId };
  };
  row("lock", "ETH, no oracle, first lock of the sender", g((await lockOn(plain, A[5], { recipient: A[2], amount: 1n })).r));
  row("lock", "ETH, no oracle, later lock", g((await lockOn(plain, A[5], { recipient: A[2], amount: 1n })).r));
  row("lock", "ETH, with oracle, first lock", g((await lockOn(escrow, A[1], { recipient: A[2], amount: 1n })).r));
  row("lock", "ERC-20, with oracle", g((await lockOn(escrow, A[1], { token: tok.address, recipient: A[2], amount: 5n })).r));

  const claimCase = async (to, label, fn = "claim") => {
    const l = await lockOn(escrow, A[1], { recipient: fn === "claim" ? to : A[2], amount: 10n ** 15n });
    const r = fn === "claim" ? await escrow.send(A[9], "claim", [l.id, l.secret]) : await escrow.send(A[2], "claimTo", [l.id, l.secret, to]);
    const gas = g(r);
    row(fn, label, gas);
    return gas;
  };
  await claimCase(A[3], "ETH to an EOA");
  await claimCase(rejecter.address, "ETH, recipient reverts (credited)");
  const burn = await claimCase(burner.address, "ETH, recipient burns its 50k (credited)");
  const bombed = await claimCase(bomb.address, "ETH, recipient returns 120 kB");
  await claimCase(heavy.address, "ETH, heavy recipient (credited)");
  await claimCase(A[4], "ETH to an EOA", "claimTo");
  await claimCase(burner.address, "ETH to a gas burner (credited)", "claimTo");
  const tl = await lockOn(escrow, A[1], { token: tok.address, recipient: A[2], amount: 5n });
  row("claim", "ERC-20", g(await escrow.send(A[9], "claim", [tl.id, tl.secret])));

  const rl = await lockOn(escrow, A[1], { recipient: A[2], amount: 1n, hours: 1 });
  const rl2 = await lockOn(escrow, A[1], { recipient: A[2], amount: 1n, hours: 1 });
  const rb = await (async () => {
    const s = newSecret();
    const r = await rejecter.send(A[0], "lockNative", [escrow.address, A[2], s.hashLock, BigInt(evm.now() + HOUR)], 1n);
    return escrow.events(r.receipt)[0].args.lockId;
  })();
  evm.warp(2 * HOUR);
  row("refund", "ETH to an EOA", g(await escrow.send(A[9], "refund", [rl.id])));
  row("refundTo", "ETH to an EOA", g(await escrow.send(A[1], "refundTo", [rl2.id, A[6]])));
  row("refund", "ETH, sender reverts (credited)", g(await escrow.send(A[9], "refund", [rb])));

  row("withdrawNativeCredit", "credited contract to an EOA", g(await rejecter.send(A[0], "withdraw", [escrow.address, A[7]])));
  row("pushNativeCredit", "heavy receiver", g(await escrow.send(A[9], "pushNativeCredit", [heavy.address])));
  const pb = await escrow.send(A[9], "pushNativeCredit", [burner.address], 0n, 1_000_000n);
  assert.equal(pb.ok, false);
  row("pushNativeCredit", "gas burner, 1M gas limit (reverts, all gas spent)", BigInt(pb.receipt?.gasUsed ?? 1_000_000n));

  console.log("\n" + rows.map((r) => `${r.fn.padEnd(22)} ${String(r.gas).padStart(9)}  ${r.case}`).join("\n"));
  // A hostile ETH recipient can make a third-party claim cost at most ~ the 50k it is given plus
  // the copy of its return data: bounded, never a freeze.
  assert.ok(burn < 160_000n, `burner claim ${burn}`);
  assert.ok(bombed < 200_000n, `return-bomb claim ${bombed}`);
  void ZERO32;
});
