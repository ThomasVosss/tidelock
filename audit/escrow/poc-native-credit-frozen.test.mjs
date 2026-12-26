// PoC: a contract recipient that accepts ETH but needs more than NATIVE_PAY_GAS (50 000) to do so,
// and cannot make arbitrary calls, gets its ETH booked to nativeCredit with no way to ever receive
// it. The claim still completes and reveals the secret, so the counterparty takes the other leg:
// the recipient loses both. Nobody (not the recipient, not a third party) can push the credit with
// more gas. The Claimed event looks the same as for a paid claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditEvm, HOUR, NATIVE, ZERO, newSecret } from "./lib.mjs";

test("ETH for a receiver that needs > 50k gas is credited and frozen; the secret is still revealed", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const heavy = await evm.deploy("HeavyReceiver");

  // The receiver accepts ETH from a normal transfer.
  assert.ok((await evm.send(A[1], heavy.address, "0x", 1n)).ok);
  assert.equal(await heavy.read("count"), 1n);

  const s = newSecret();
  const r = await escrow.send(A[2], "lock", [NATIVE, heavy.address, 10n ** 18n, s.hashLock, BigInt(evm.now() + 3 * HOUR)], 10n ** 18n);
  const lockId = escrow.events(r.receipt)[0].args.lockId;
  const balBefore = await evm.balance(heavy.address);

  const c = await escrow.send(A[5], "claim", [lockId, s.secret]); // anyone may submit
  assert.ok(c.ok);
  const names = escrow.events(c.receipt).map((e) => e.eventName);
  assert.deepEqual(names, ["NativeCredited", "Claimed"]);
  assert.equal(await escrow.read("secretOf", [lockId]), s.secret); // the counterparty can now claim the other leg
  assert.equal((await escrow.read("getLock", [lockId])).state, 2); // "Claimed"
  assert.equal(await evm.balance(heavy.address), balBefore); // nothing arrived
  assert.equal(await escrow.read("nativeCredit", [heavy.address]), 10n ** 18n);

  // Only msg.sender == heavy can withdraw; it has no function to do so. No other path exists.
  const writable = escrow.abi.filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure").map((x) => x.name);
  assert.deepEqual(writable.sort(), ["claim", "lock", "refund", "withdrawNativeCredit"]);
  assert.equal((await escrow.send(A[5], "withdrawNativeCredit", [heavy.address])).ok, false); // credits the caller, not heavy
  assert.equal(await evm.balance(escrow.address), 10n ** 18n); // frozen in the escrow for good
});

test("control: a small contract sender that tries to re-enter on refund is paid directly, re-entry fails", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const heavy = await evm.deploy("HeavyReceiver");
  const re = await evm.deploy("Reenterer");
  await re.send(A[0], "arm", [escrow.address, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`, NATIVE]);
  const s = newSecret();
  const expiry = BigInt(evm.now() + 3 * HOUR);
  const r = await re.send(A[1], "lockNative", [s.hashLock, heavy.address, expiry], 10n ** 18n);
  assert.ok(r.ok);
  const lockId = escrow.events(r.receipt).find((e) => e.eventName === "Locked").args.lockId;
  evm.setClock(Number(expiry));
  const f = await escrow.send(A[5], "refund", [lockId]);
  assert.ok(f.ok);
  // The Reenterer's receive tries to re-enter (three failed calls) and then accepts: it is paid
  // directly, which shows the 50k budget is enough for small receivers; it is heavy receivers that lose.
  assert.ok((await re.read("attempts")) > 0n);
  assert.equal(await re.read("successes"), 0n);
  assert.equal(await escrow.read("nativeCredit", [re.address]), 0n);
});
