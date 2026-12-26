// PoC (High): a lock whose hash lock is sha256(0x00..00) can be claimed with the all-zero secret.
// secretOf() then still returns bytes32(0), the value it has for every unclaimed lock, and the
// project's reader (src/evm.mjs revealedSecret) treats zero as "not revealed". In the SELL flow the
// resolver learns the secret only from revealedSecret (src/resolver/bot.mjs, handleSell, the
// `revealedSecret(...)` call): it never claims the user's ROOT, the user's IceRoot lock expires and
// refunds, and the user keeps both the ROOT and the resolver's ETH/USDC.
//
// The test asserts the bad behaviour: it passes on the current contract and fails once lock()
// refuses that hash lock (patches/01-zero-secret.diff).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom } from "viem";
import { auditEvm, openLock, HOUR, NATIVE, ZERO, ZERO32, sha } from "./lib.mjs";
import { readEvmLock, revealedSecret } from "../../src/evm.mjs";

const H0 = sha(ZERO32); // 0x66687aad...: the hash lock of the all-zero secret

test("a claim with the all-zero secret is invisible to secretOf and to the resolver's reader", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const RESOLVER = A[1], USER = A[2];
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const pub = createPublicClient({ transport: custom(evm.provider) });

  // SELL: the user picked the hash lock (sha256 of 32 zero bytes) and locked ROOT on IceRoot with it;
  // nothing in the request checks refuse it (src/protocol.mjs checkRequestShape checks the format only).
  // The resolver locks 2 ETH for the user here with the same hash lock: lock() accepts it.
  const lockId = await openLock(evm, escrow, RESOLVER, { token: NATIVE, recipient: USER, amount: 2n * 10n ** 18n, hashLock: H0, expiry: evm.now() + 6 * HOUR });

  // The user claims with the all-zero secret and is paid.
  const before = await evm.balance(USER);
  const c = await escrow.send(USER, "claim", [lockId, ZERO32]);
  assert.ok(c.ok);
  assert.equal((await evm.balance(USER)) - before, 2n * 10n ** 18n);
  assert.equal((await escrow.read("getLock", [lockId])).state, 2); // Claimed

  // What the resolver reads: the secret slot is indistinguishable from "never claimed".
  assert.equal(await escrow.read("secretOf", [lockId]), ZERO32);
  assert.equal(await revealedSecret(pub, escrow.address, lockId), null);

  // The resolver's SELL step (bot.mjs): no secret -> it does not claim ROOT; it would refund only an
  // Open lock past expiry, and this one is Claimed. Nothing ever happens on the IceRoot side.
  const view = await readEvmLock(pub, escrow.address, lockId);
  const resolverClaimsRoot = (await revealedSecret(pub, escrow.address, lockId)) !== null;
  const resolverRefunds = view.state === 1;
  assert.equal(resolverClaimsRoot, false);
  assert.equal(resolverRefunds, false);
  // The user's ROOT lock then expires and the user refunds it: the user ends with the 2 ETH and the ROOT.
});

test("control: the Claimed event does carry the secret, and the state says Claimed", async () => {
  const evm = await auditEvm();
  const A = evm.accounts;
  const escrow = await evm.deploy("SwapEscrow", [ZERO, [NATIVE], [10n ** 19n]]);
  const lockId = await openLock(evm, escrow, A[1], { recipient: A[2], amount: 1n, hashLock: H0 });
  const c = await escrow.send(A[3], "claim", [lockId, ZERO32]);
  const ev = escrow.events(c.receipt).find((e) => e.eventName === "Claimed");
  assert.equal(ev.args.secret, ZERO32); // a reader keyed on state + event would see it; secretOf alone cannot
});
