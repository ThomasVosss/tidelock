// Token behaviour matrix: what the escrow does with each kind of token, at lock time and when the
// token changes while a lock is open. Each test states the observed behaviour; findings.md says
// which of them matter (most do not for ETH + Circle USDC, the only listing planned).
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData } from "viem";
import { auditEvm, openLock, newSecret, revertName, HOUR, ZERO } from "./lib.mjs";

const MAXU = 2n ** 256n - 1n;

async function setup(tokenName, args = [], cap = 10n ** 30n) {
  const evm = await auditEvm();
  const A = evm.accounts;
  const t = await evm.deploy(tokenName, args);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [t.address], [cap]]);
  await t.send(A[0], "mint", [A[1], 10n ** 45n]);
  await t.send(A[1], "approve", [escrow.address, MAXU]);
  const lock = async (amount, recipient = A[2], hours = 3) => {
    const s = newSecret();
    const r = await escrow.send(A[1], "lock", [t.address, recipient, amount, s.hashLock, BigInt(evm.now() + hours * HOUR)]);
    return { ...s, r, id: r.ok ? escrow.events(r.receipt)[0].args.lockId : null };
  };
  return { evm, A, t, escrow, lock };
}

test("fee on transfer: refused at lock when the fee is non-zero; a fee switched on mid-lock short-pays silently", async () => {
  const { evm, A, t, escrow, lock } = await setup("FeeSwitchToken");
  await t.send(A[0], "setFee", [100n]); // 1 %
  assert.equal(revertName((await lock(10_000n)).r.error), "UnexpectedTokenAmount");
  assert.ok((await lock(99n)).r.ok); // fee rounds to 0 below 100 units: exact delivery, accepted
  await t.send(A[0], "setFee", [0n]);
  const l = await lock(10_000n);
  await t.send(A[0], "setFee", [500n]);
  const c = await escrow.send(A[9], "claim", [l.id, l.secret]);
  assert.deepEqual(escrow.events(c.receipt).map((e) => e.eventName), ["Claimed"]); // nothing says 9 500 of 10 000
  assert.equal(await t.read("balanceOf", [A[2]]), 9_500n);
  void evm;
});

test("rebasing down: the escrow becomes insolvent, the last lock can be neither claimed nor refunded; up: surplus stuck", async () => {
  const { evm, A, t, escrow, lock } = await setup("RebasingToken");
  const a = await lock(1_000n), b = await lock(1_000n, A[3], 1);
  await t.send(A[0], "setIndex", [9n * 10n ** 17n]); // -10 %
  assert.ok((await escrow.send(A[9], "claim", [a.id, a.secret])).ok); // first come, paid in full
  evm.warp(2 * HOUR);
  assert.equal(revertName((await escrow.send(A[9], "refund", [b.id])).error), "TransferFailed");
  await t.send(A[0], "setIndex", [2n * 10n ** 18n]); // up: now more than enough, the surplus has no owner
  assert.ok((await escrow.send(A[9], "refund", [b.id])).ok);
  assert.ok((await t.read("balanceOf", [escrow.address])) > 0n);
});

test("pausable (USDC-like): everything reverts while paused, the lock stays Open, and works again after", async () => {
  const { evm, A, t, escrow, lock } = await setup("UsdcLike");
  const l = await lock(5n, A[2], 1);
  await t.send(A[0], "setPaused", [true]);
  assert.equal(revertName((await escrow.send(A[2], "claim", [l.id, l.secret])).error), "TransferFailed");
  assert.equal(revertName((await escrow.send(A[2], "claimTo", [l.id, l.secret, A[3]])).error), "TransferFailed");
  assert.equal(await escrow.read("secretOf", [l.id]), `0x${"0".repeat(64)}`); // a reverted claim reveals nothing on chain
  evm.warp(2 * HOUR); // the pause spans the expiry: the recipient can no longer claim
  assert.equal(revertName((await escrow.send(A[1], "refundTo", [l.id, A[4]])).error), "TransferFailed");
  await t.send(A[0], "setPaused", [false]);
  assert.equal(revertName((await escrow.send(A[2], "claim", [l.id, l.secret])).error), "Expired");
  assert.ok((await escrow.send(A[9], "refund", [l.id])).ok);
});

test("blocklist in both directions (USDC-like): redirects get round a blocked party, nothing gets round a blocked escrow", async () => {
  const { evm, A, t, escrow, lock } = await setup("UsdcLike");
  const l1 = await lock(5n), l2 = await lock(6n, A[2], 1), l3 = await lock(7n, A[2], 1);
  await t.send(A[0], "setBlocked", [A[2], true]);
  assert.equal(revertName((await escrow.send(A[9], "claim", [l1.id, l1.secret])).error), "TransferFailed");
  assert.ok((await escrow.send(A[2], "claimTo", [l1.id, l1.secret, A[5]])).ok);
  await t.send(A[0], "setBlocked", [A[1], true]); // the sender is blocked too: it cannot lock any more
  assert.equal(revertName((await lock(1n, A[3])).r.error), "TransferFailed");
  evm.warp(2 * HOUR);
  assert.equal(revertName((await escrow.send(A[9], "refund", [l2.id])).error), "TransferFailed");
  assert.ok((await escrow.send(A[1], "refundTo", [l2.id, A[6]])).ok);
  await t.send(A[0], "setBlocked", [escrow.address, true]);
  assert.equal(revertName((await escrow.send(A[1], "refundTo", [l3.id, A[6]])).error), "TransferFailed");
});

test("transfer returning false, nothing, a non-bool word, 64 bytes; reverting on zero; reverting", async () => {
  const { evm, A, t, escrow, lock } = await setup("ModeToken");
  const results = {};
  for (const [mode, name] of [[3, "returns false"], [4, "reverts"], [5, "returns the word 2"], [6, "returns 64 bytes (true, junk)"], [7, "reverts on zero"], [2, "returns nothing, moves nothing"], [1, "returns true, moves nothing"]]) {
    await t.send(A[0], "setMode", [0n]);
    const l = await lock(10n);
    await t.send(A[0], "setMode", [BigInt(mode)]);
    const lk = await lock(10n);
    await t.send(A[0], "setMode", [BigInt(mode)]);
    const c = await escrow.send(A[9], "claim", [l.id, l.secret]);
    results[name] = { lock: lk.r.ok ? "ok" : revertName(lk.r.error), claim: c.ok ? "ok" : revertName(c.error), recipientGot: await t.read("balanceOf", [A[2]]) };
    await t.send(A[0], "setMode", [0n]);
    // reset the recipient for the next row
    const got = await t.read("balanceOf", [A[2]]);
    if (got) await t.send(A[2], "transfer", [A[8], got]);
  }
  console.log(JSON.stringify(results, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1));
  assert.equal(results["returns false"].claim, "TransferFailed");
  assert.equal(results["reverts"].claim, "TransferFailed");
  assert.equal(results["returns the word 2"].claim, "empty revert"); // abi.decode(bool) fails: no TransferFailed
  assert.equal(results["returns 64 bytes (true, junk)"].claim, "ok");
  assert.equal(results["reverts on zero"].claim, "ok"); // amounts are never zero
  // The two silent no-ops: lock() is protected by its balance check, claim() is not.
  assert.equal(results["returns nothing, moves nothing"].lock, "UnexpectedTokenAmount");
  assert.equal(results["returns true, moves nothing"].lock, "UnexpectedTokenAmount");
  assert.equal(results["returns nothing, moves nothing"].claim, "ok");
  assert.equal(results["returns true, moves nothing"].claim, "ok");
  assert.equal(results["returns true, moves nothing"].recipientGot, 0n);
  void evm;
});

test("upgradeable token pointed at an implementation without code: claim succeeds, pays nothing, reveals the secret", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const impl = await evm.deploy("ProxyTokenImpl");
  const proxyAddr = (await evm.deploy("MiniProxy", [impl.address])).address;
  const t = evm.bind("ProxyTokenImpl", proxyAddr);
  const proxy = evm.bind("MiniProxy", proxyAddr);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [proxyAddr], [10n ** 12n]]);
  await t.send(A[0], "mint", [A[1], 10n ** 9n]);
  await t.send(A[1], "approve", [escrow.address, MAXU]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { token: proxyAddr, recipient: A[2], amount: 10n ** 8n, hashLock: s.hashLock });
  await proxy.send(A[0], "upgradeTo", [A[7]]); // an address with no code: every call "succeeds", returns nothing
  const c = await escrow.send(A[9], "claim", [id, s.secret]);
  assert.ok(c.ok);
  assert.equal((await escrow.read("getLock", [id])).state, 2); // Claimed for good
  assert.equal(await escrow.read("secretOf", [id]), s.secret); // the counterparty takes the other leg
  await proxy.send(A[0], "upgradeTo", [impl.address]);
  assert.equal(await t.read("balanceOf", [A[2]]), 0n); // the recipient got nothing
  assert.equal(await t.read("balanceOf", [escrow.address]), 10n ** 8n); // the funds sit in the escrow, ownerless
});

test("ERC-777 style hooks: re-entry from the hook is refused in lock, claim, claimTo, refund and refundTo", async () => {
  const { evm, A, t, escrow, lock } = await setup("HookToken");
  const party = await evm.deploy("Party");
  await t.send(A[0], "setHook", [party.address]);
  await party.send(A[0], "arm", [escrow.address, `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`]); // attacks during the locks too
  const a = await lock(5n), b = await lock(5n, A[2], 1), c = await lock(5n, A[2], 1), d = await lock(5n);
  await party.send(A[0], "arm", [escrow.address, d.id, d.secret]);
  assert.ok((await escrow.send(A[9], "claim", [a.id, a.secret])).ok);
  assert.ok((await escrow.send(A[2], "claimTo", [d.id, d.secret, A[4]])).ok);
  evm.warp(2 * HOUR);
  assert.ok((await escrow.send(A[9], "refund", [b.id])).ok);
  assert.ok((await escrow.send(A[1], "refundTo", [c.id, A[3]])).ok);
  assert.equal(await party.read("attempts"), 8n); // 4 locks + claim, claimTo, refund, refundTo
  assert.equal(await party.read("successes"), 0n);
});

test("0 and 36 decimals, and a cap of 2^256-1 with an amount of 2^256-1: caps are base units, nothing overflows", async () => {
  for (const d of [0, 36]) {
    const { escrow, lock, t, A } = await setup("AToken", [d], d === 0 ? 3n : 10n ** 40n);
    const l = await lock(d === 0 ? 3n : 10n ** 40n);
    assert.ok(l.r.ok);
    assert.equal(revertName((await lock(d === 0 ? 4n : 10n ** 40n + 1n)).r.error), "AboveCap");
    assert.ok((await escrow.send(A[9], "claim", [l.id, l.secret])).ok);
    assert.equal(await t.read("balanceOf", [A[2]]), d === 0 ? 3n : 10n ** 40n);
  }
  const evm = await auditEvm();
  const A = evm.accounts;
  const t = await evm.deploy("AToken", [18]);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [t.address], [MAXU]]);
  await t.send(A[0], "mint", [A[1], MAXU]);
  await t.send(A[1], "approve", [escrow.address, MAXU]);
  const s = newSecret();
  const id = await openLock(evm, escrow, A[1], { token: t.address, recipient: A[2], amount: MAXU, hashLock: s.hashLock });
  assert.ok((await escrow.send(A[9], "claim", [id, s.secret])).ok);
  assert.equal(await t.read("balanceOf", [A[2]]), MAXU);
});

test("a token that lowers the escrow's balance during transferFrom: lock reverts with Panic(0x11), not UnexpectedTokenAmount", async () => {
  const { evm, A, t, escrow, lock } = await setup("SkimToken");
  await t.send(A[0], "mint", [escrow.address, 1_000n]); // a donation sitting in the escrow
  await t.send(A[0], "setSkim", [50n]);
  assert.equal(revertName((await lock(10n)).r.error), "Panic(0x11)");
  void evm; void escrow;
});

test("expiry is a uint64: calldata with high bits set in the expiry word is refused by the ABI decoder", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const t = await evm.deploy("AToken", [18]);
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [t.address], [10n]]);
  const data = encodeFunctionData({ abi: escrow.abi, functionName: "lock", args: [t.address, A[2], 1n, `0x${"11".repeat(32)}`, BigInt(evm.now() + 3 * HOUR)] });
  const word = data.slice(10 + 4 * 64, 10 + 5 * 64);
  const bad = data.slice(0, 10 + 4 * 64) + "01" + word.slice(2);
  const r = await evm.send(A[1], escrow.address, bad);
  assert.equal(revertName(r.error), "empty revert");
});
