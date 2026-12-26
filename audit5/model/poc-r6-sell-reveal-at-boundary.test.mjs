// PoC (finding A3): SELL, the user's side. The client reveals the secret as soon as the resolver's
// token lock has evm.minConfirmations confirmations (3 on the test network page), i.e. at exactly
// that depth. A reorganization of that depth, the depth the setting is meant to tolerate, removes
// the lock's block; the resolver does not put its lock transaction back (it replaces its nonce),
// so the user's claim has nothing to claim, while the secret is already public and opens the
// user's ROOT lock for the resolver. The reorganization is emulated with evm_snapshot / evm_revert.
import { test } from "node:test";
import assert from "node:assert/strict";
import { swapFixture } from "../../audit2/fuzz/lib/poc-client.mjs";

test("SELL: the client reveals at exactly minConfirmations; a reorganization of that depth takes the tokens away", async () => {
  const F = await swapFixture("sell");
  F.m.minConfirmations = 3;
  await F.take();
  const rpc = (method, params = []) => F.evm.provider.request({ method, params });
  const snap = await rpc("evm_snapshot");
  const lockId = await F.resolverEvmLock(); // its block: 1 confirmation
  let conf = 1;
  let err = null;
  while (!F.rec.secretOut && conf < 10) {
    await rpc("evm_setAutomine", [false]);
    err = await F.step({ evm: F.act(), persist: () => {} }); // the claim is sent but not mined
    await rpc("evm_setAutomine", [true]);
    if (F.rec.secretOut) break;
    await rpc("hardhat_mine", ["0x1"]);
    conf++;
  }
  assert.equal(F.rec.secretOut, true, "the secret went out");
  assert.equal(conf, 3, "at exactly 3 confirmations");
  const secret = F.sent.find((x) => x.fn === "claim")?.args?.[1];
  assert.ok(secret, "the claim, with the secret, was broadcast");
  await rpc("evm_revert", [snap]); // a 3-block reorganization: the lock (and the pending claim) are gone
  assert.equal((await F.evmLock(lockId))?.state ?? 0, 0, "the token lock no longer exists");
  for (let i = 0; i < 3; i++) await F.step({ evm: F.act(), persist: () => {} });
  assert.notEqual(F.rec.state, "completed");
  // The resolver claims the user's ROOT with the public secret: the user ends with neither side.
  Object.assign(F.locks[F.rec.userLock], { state: "claimed", secret: String(secret).replace(/^0x/, ""), closedHeight: F.tip.height });
  assert.equal(F.locks[F.rec.userLock].state, "claimed");
  void err;
});
