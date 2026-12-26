// PoC (Low): claimTo / refundTo send a lock's funds to an address that neither the sanctions oracle
// nor the token's own blocklist ever looked at.
//  1. A recipient that the token issuer has frozen (USDC blocklist: transfers to or from it revert)
//     moves the locked USDC to a fresh address with claimTo. The same for a frozen sender with
//     refundTo. The escrow becomes a way around an issuer freeze, which is the kind of use that
//     gets a contract address itself blocklisted; once the escrow is blocklisted, every open USDC
//     lock is frozen for everyone (claim, claimTo, refund and refundTo all revert).
//  2. `to` is not screened: an address the oracle lists, which lock() refuses as a recipient, is
//     paid through claimTo / refundTo by any unlisted party.
//  3. A party the oracle has listed since the lock was opened can still redirect its funds anywhere.
// The tests assert the current behaviour (they pass now).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, openLock, newSecret, revertName, HOUR, ZERO } from "./lib.mjs";

let evm, A, escrow, usdc, oracle;
const SENDER = 1, RECIPIENT = 2, FRESH = 3, LISTED = 4;

beforeEach(async () => {
  evm = await auditEvm();
  A = evm.accounts;
  usdc = await evm.deploy("UsdcLike");
  oracle = await evm.deploy("MockSanctions");
  escrow = await evm.deploy("SwapEscrow", [oracle.address, [usdc.address], [10n ** 12n]]);
  await usdc.send(A[0], "mint", [A[SENDER], 10n ** 11n]);
  await usdc.send(A[SENDER], "approve", [escrow.address, 2n ** 256n - 1n]);
});

test("a recipient frozen by the issuer moves the USDC to a fresh address with claimTo", async () => {
  const s = newSecret();
  const id = await openLock(evm, escrow, A[SENDER], { token: usdc.address, recipient: A[RECIPIENT], amount: 5_000n * 10n ** 6n, hashLock: s.hashLock });
  await usdc.send(A[0], "setBlocked", [A[RECIPIENT], true]); // issuer freeze
  assert.equal(revertName((await usdc.send(A[RECIPIENT], "transfer", [A[FRESH], 1n])).error), "Error(string)"); // frozen on the token
  const r = await escrow.send(A[RECIPIENT], "claimTo", [id, s.secret, A[FRESH]]);
  assert.ok(r.ok);
  assert.equal(await usdc.read("balanceOf", [A[FRESH]]), 5_000n * 10n ** 6n); // the freeze did not hold
});

test("a sender frozen by the issuer takes the refund to a fresh address with refundTo", async () => {
  const s = newSecret();
  const id = await openLock(evm, escrow, A[SENDER], { token: usdc.address, recipient: A[RECIPIENT], amount: 10n ** 6n, hashLock: s.hashLock, expiry: evm.now() + 2 * HOUR });
  await usdc.send(A[0], "setBlocked", [A[SENDER], true]);
  evm.warp(3 * HOUR);
  assert.ok((await escrow.send(A[SENDER], "refundTo", [id, A[FRESH]])).ok);
  assert.equal(await usdc.read("balanceOf", [A[FRESH]]), 10n ** 6n);
});

test("the payee of claimTo / refundTo is never screened: a listed address is paid", async () => {
  await oracle.send(A[0], "set", [A[LISTED], true]);
  const s = newSecret();
  // lock() refuses the listed address as a recipient...
  const r0 = await escrow.send(A[SENDER], "lock", [usdc.address, A[LISTED], 1n, s.hashLock, BigInt(evm.now() + 3 * HOUR)]);
  assert.equal(revertName(r0.error), "Screened");
  // ...but an unlisted recipient can have the escrow pay it directly.
  const id = await openLock(evm, escrow, A[SENDER], { token: usdc.address, recipient: A[RECIPIENT], amount: 7n, hashLock: s.hashLock });
  assert.ok((await escrow.send(A[RECIPIENT], "claimTo", [id, s.secret, A[LISTED]])).ok);
  assert.equal(await usdc.read("balanceOf", [A[LISTED]]), 7n);
});

test("a party listed after the lock was opened still redirects its funds anywhere", async () => {
  const s = newSecret();
  const id = await openLock(evm, escrow, A[SENDER], { token: usdc.address, recipient: A[RECIPIENT], amount: 9n, hashLock: s.hashLock });
  await oracle.send(A[0], "set", [A[RECIPIENT], true]);
  assert.equal(await escrow.read("isScreened", [A[RECIPIENT]]), true);
  assert.ok((await escrow.send(A[RECIPIENT], "claimTo", [id, s.secret, A[FRESH]])).ok);
  assert.equal(await usdc.read("balanceOf", [A[FRESH]]), 9n);
});

test("consequence if the issuer answers by freezing the escrow: every open lock is stuck, no path out", async () => {
  const locks = [];
  for (let i = 0; i < 3; i++) {
    const s = newSecret();
    locks.push({ ...s, id: await openLock(evm, escrow, A[SENDER], { token: usdc.address, recipient: A[RECIPIENT], amount: 100n, hashLock: s.hashLock, expiry: evm.now() + 2 * HOUR }) });
  }
  await usdc.send(A[0], "setBlocked", [escrow.address, true]);
  const [a, b, c] = locks;
  assert.equal(revertName((await escrow.send(A[9], "claim", [a.id, a.secret])).error), "TransferFailed");
  assert.equal(revertName((await escrow.send(A[RECIPIENT], "claimTo", [b.id, b.secret, A[FRESH]])).error), "TransferFailed");
  evm.warp(3 * HOUR);
  assert.equal(revertName((await escrow.send(A[9], "refund", [c.id])).error), "TransferFailed");
  assert.equal(revertName((await escrow.send(A[SENDER], "refundTo", [c.id, A[FRESH]])).error), "TransferFailed");
  assert.equal(await usdc.read("balanceOf", [escrow.address]), 300n);
});
