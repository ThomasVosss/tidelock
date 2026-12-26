// LOW (needs a state rollback and about 2^32 hashes of grinding; reopens N-2 / N-3).
//
// N-2 / N-3 made recovery follow every open lock with the journaled hash lock, one swap each, so a
// decoy only adds to the resolver's gain. But each recovered swap is stored under the id
// `recovered-<16 hex of the hash lock>-<first 8 hex of the user's lock id>`, and a second lock whose
// id begins with the same 8 hex characters is dropped ("if (mine[id]) return"). Lock ids are hashes
// the counterparty controls: on IceRoot the lock id is the id of the user's own transaction, on
// Ethereum it is keccak of terms the user picks (amount, expiry). Signing the real lock first and
// varying the decoy (its memo, amount or expiry) until its id shares the first 32 bits takes about
// 2^32 hashes. Sent first, the decoy takes the slot and the real lock is never followed.
//
// The harness's IceRoot node lets the test choose lock ids, which stands for the grinding. Asserts on
// r11 that the real lock is never claimed after the rollback; patch 01 keys recovered swaps by the
// whole lock id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";

test("sale recovery: a decoy whose id shares 8 hex characters with the real lock hides it", async () => {
  const env = await setup();
  try {
    const older = readFileSync(env.config.stateFile, "utf8");
    const userIce = await iceAddress("e5e5".repeat(16));
    env.ice.setBalance(userIce, 1000n * ROOT);
    const userEvm = env.evm.accounts[2];
    const { secret, hashLock } = newSecret();
    const rootAmount = 100n * ROOT;
    const h = env.ice.state.height;
    const realId = randomBytes(32).toString("hex"); // the real lock, signed first: its id is known
    const decoyId = realId.slice(0, 8) + randomBytes(28).toString("hex"); // the ground decoy
    env.ice.addLock({ id: decoyId, sender: userIce, recipient: env.resolverIce, amount: 1n, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    const r = await env.request({ side: "sell", rootAmount, userIce, userEvm, hashLock });
    const q = await env.waitQuote(r.request.id);
    assert.ok(q);
    env.ice.addLock({ id: realId, sender: userIce, recipient: env.resolverIce, amount: rootAmount, hashLock, expiryHeight: h + 3600, createdHeight: h - 5 });
    await env.take(r.boardSecret, r.request, q, realId);
    await sleep(300);
    await env.resolver.tick();
    const [evmLock] = (await env.evm.locks({ sender: env.resolverEvm, recipient: userEvm })).filter((l) => l.hashLock.slice(2) === hashLock);
    assert.ok(evmLock, "the resolver locked its tokens");
    await env.evm.escrow.as(2).write("claim", [evmLock.lockId, `0x${secret}`]); // the seller is paid

    env.resolver.stop();
    writeFileSync(env.config.stateFile, older); // a copy from before the swap: C-1's case
    await env.restart();
    for (let i = 0; i < 5; i++) {
      await env.resolver.tick();
      env.ice.mine(3);
      await sleep(100);
    }
    const recs = Object.values(env.resolver.state).filter((e) => e.recovered);
    console.log(`recovered swaps: ${recs.map((e) => e.userLock.slice(0, 12)).join(", ")}; decoy ${env.ice.state.locks.get(decoyId).state}, real ${env.ice.state.locks.get(realId).state}`);
    // PATCHED: both are recovered and the real lock is claimed.
    assert.equal(recs.length, 1, "only one of the two locks is followed");
    assert.equal(env.ice.state.locks.get(realId).state, "open", "the real lock is never claimed");
    env.ice.mine(3700);
    env.ice.refundDirect(realId);
    assert.equal(env.ice.state.locks.get(realId).state, "refunded", "the seller keeps the tokens and its ROOT");
  } finally {
    await env.close();
  }
});
