// r6 status: FIXED (contract refuses the hash lock, protocol.mjs refuses the request, revealedSecret keys
// on the lock state). Kept as a regression test: on r6 the quote is refused and the test fails at the
// first assertion, which is the expected outcome.
// PoC: a seller whose secret is 32 zero bytes. The escrow stores the revealed secret in secretOf,
// and the resolver reads "not revealed yet" from a zero word (evm.mjs revealedSecret). The user
// claims the resolver's tokens with the zero secret; the resolver never sees a secret, never claims
// the ROOT, and the user takes the ROOT back once its lock expires: tokens and ROOT both end with
// the user.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setup, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";

test("a zero secret is claimed on Ethereum and never seen by the resolver", async () => {
  const env = await setup();
  try {
    const userIce = await iceAddress("0a11".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const secret = "00".repeat(32);
    const hashLock = createHash("sha256").update(Buffer.alloc(32)).digest("hex");
    const rootAmount = 100n * ROOT;
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q, "the resolver quotes a request whose hash lock is sha256(0^32)");
    const iceLockId = env.ice.addLock({ sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: env.ice.state.height + 3600, createdHeight: env.ice.state.height - 5 });
    await env.take(r.boardSecret, r.request, q, iceLockId);
    await sleep(300);
    await env.resolver.tick();
    const [evmLock] = (await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    assert.ok(evmLock, "the resolver locked its tokens for the user");

    await env.evm.escrow.as(2).write("claim", [evmLock.lockId, `0x${secret}`]);
    assert.equal((await env.evm.escrow.read("getLock", [evmLock.lockId])).state, 2, "the user's claim paid the user");

    for (let i = 0; i < 5; i++) {
      await env.resolver.tick();
      await sleep(100);
    }
    const iceLock = env.ice.state.locks.get(iceLockId);
    console.log(`resolver state: secret=${env.resolver.state[r.request.id].secret ?? "none"}, claimTx=${env.resolver.state[r.request.id].claimTx ?? "none"}; ROOT lock ${iceLock.state}`);
    assert.equal(iceLock.state, "open", "the resolver never claimed the ROOT");

    // The ROOT lock expires and the user takes it back.
    env.ice.mine(3700);
    const before = env.ice.balance(userIce);
    env.ice.refundDirect(iceLockId);
    assert.equal(env.ice.state.locks.get(iceLockId).state, "refunded");
    assert.equal(env.ice.balance(userIce) - before, rootAmount, "the user has its ROOT back as well as the tokens");
  } finally {
    await env.close();
  }
});
