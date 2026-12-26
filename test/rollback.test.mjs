// The resolver restarted from a copy of its state made before its own lock, once a NEW lock could no
// longer be made: its earlier lock is adopted before any check of a new lock, and the swap is
// followed to its claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { setup, newSecret, iceAddress, ROOT } from "./helpers/resolver-harness.mjs";
import { readEvmLock } from "../src/evm.mjs";

const strip = (h) => String(h).replace(/^0x/, "");
const chainNow = async (env) => Number((await env.evm.pub.getBlock()).timestamp);
async function tickUntil(env, cond, n = 30) {
  for (let k = 0; k < n; k++) {
    if (await cond()) return true;
    await env.advance(4); // a block, and time for the relay read caches to expire
    await env.resolver.tick();
  }
  return cond();
}
// The state file as it was before the resolver's own lock (or before the TAKE): the entry of `id`
// without the fields written from then on.
function olderCopy(env, id, fields) {
  const st = JSON.parse(readFileSync(env.config.stateFile, "utf8"));
  for (const f of fields) delete st[id][f];
  return JSON.stringify(st);
}
async function restartFrom(env, text) {
  env.resolver.stop();
  writeFileSync(env.config.stateFile, text);
  rmSync(`${env.config.stateFile}.bak`, { force: true });
  await env.restart();
}

test("purchase: restored from a copy made before its ROOT lock, after a new lock could no longer be made, the resolver still claims the tokens", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("b611".repeat(16));
    const { secret, hashLock } = newSecret();
    const r = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[2], hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "quoted");
    const userLock = await env.evm.userLock(2, { recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock, expiry: (await chainNow(env)) + 12 * 3600 });
    await env.take(r.boardSecret, r.request, q, strip(userLock));
    assert.ok(await tickUntil(env, () => env.resolver.state[r.request.id]?.myLock), "the resolver locks ROOT");
    const myLock = env.resolver.state[r.request.id].myLock;
    const copy = olderCopy(env, r.request.id, ["myLock", "myLockBytes", "onChain", "posted", "waiting"]);
    env.ice.claimDirect(myLock, secret); // the user claims the ROOT: the secret is public
    await env.advance(6000); // the token lock no longer has what a NEW ROOT lock would need
    await restartFrom(env, copy);
    await tickUntil(env, async () => (await readEvmLock(env.evm.pub, env.evm.escrow.address, userLock))?.state === 2);
    assert.equal((await readEvmLock(env.evm.pub, env.evm.escrow.address, userLock)).state, 2, `the user's token lock is claimed (resolver: ${env.resolver.state[r.request.id]?.waiting})`);
  } finally {
    await env.close();
  }
});

for (const stage of ["after the TAKE", "before the TAKE"]) {
  test(`sale: restored from a copy made ${stage}, before its escrow lock, once the quote is over, the resolver still claims the ROOT`, async () => {
    const env = await setup();
    try {
      const userIce = await iceAddress((stage === "after the TAKE" ? "5e11" : "5e22").repeat(16));
      env.ice.setBalance(userIce, 1000n * ROOT);
      const { secret, hashLock } = newSecret();
      const r = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce, userEvm: env.evm.accounts[3], hashLock });
      const q = await env.waitQuote(r.request.id);
      assert.ok(q, "quoted");
      const h0 = env.ice.state.height;
      const lockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: 100n * ROOT, hashLock, expiryHeight: h0 + 3600, createdHeight: h0 - 5 });
      await env.take(r.boardSecret, r.request, q, lockId);
      assert.ok(await tickUntil(env, () => env.resolver.state[r.request.id]?.myLock), "the resolver locks the tokens");
      const myLock = env.resolver.state[r.request.id].myLock;
      const fields = ["lockTx", "myLock", "lockNonce", "posted", "waiting", ...(stage === "before the TAKE" ? ["userLock", "lockSeen", "lastLook"] : [])];
      const copy = olderCopy(env, r.request.id, fields);
      await env.evm.escrow.as(3).write("claim", [`0x${myLock}`, `0x${secret}`]); // the user claims: the secret is public
      env.ice.mine(1400); // the ROOT lock no longer has what a NEW escrow lock would need
      await env.advance(1200); // and the quote is long over
      await restartFrom(env, copy);
      await tickUntil(env, () => env.ice.state.locks.get(lockId).state === "claimed");
      assert.equal(env.ice.state.locks.get(lockId).state, "claimed", `the user's ROOT lock is claimed (resolver: ${JSON.stringify(env.resolver.state[r.request.id]?.waiting)}, done ${env.resolver.state[r.request.id]?.done})`);
    } finally {
      await env.close();
    }
  });
}
