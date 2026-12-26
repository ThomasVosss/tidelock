// HIGH: a TAKE that names a lock which does not exist turns a free quote into a reservation that
// never ends. It is not limited by maxUntakenShare (the entry counts as "taken"), not by the quote
// window (only untaken quotes expire in committed() and tick()), and it survives restarts (it is
// in the state file). No lock, no funds, no fee: a few signed board events from fresh keys and
// fresh (never funded) addresses reserve the whole inventory for good.
//
// src/resolver/bot.mjs:
//   onTake()      sets e.userLock = t.lockId for any well-formed 32-byte id (no chain read)
//   committed()   `if (!e.userLock && t > validUntil + window) continue;` -> a taken entry counts forever
//   tick()        the release (`e.released = true`) only runs for `!e.userLock`
//   handleSell()  a lock that is not on chain only gives `wait(... "the ROOT lock is not on chain")`
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT, sleep, logs } from "../../test/helpers/resolver-harness.mjs";

const freshIce = () => iceAddress(randomBytes(32).toString("hex"));
const freshEvm = () => `0x${randomBytes(20).toString("hex")}`;

test("TAKE with a lock id that does not exist reserves inventory forever, past the untaken cap", async () => {
  const env = await setup(); // 10 ETH, 0.1 ETH gas reserve: 9.9 ETH of book; half may be untaken
  try {
    const tick = async (n = 2) => { for (let i = 0; i < n; i++) { await env.resolver.tick(); await sleep(100); } };

    // Round 1 and 2: each 49 000 ROOT request (4.8 ETH) is just under the untaken half. After each
    // quote, a TAKE with a random lock id moves it from "untaken" to "taken", so the next one fits.
    for (let round = 0; round < 2; round++) {
      const r = await env.request({ side: "sell", rootAmount: 49_000n * ROOT, userIce: await freshIce(), userEvm: freshEvm(), hashLock: newSecret().hashLock });
      const q = await env.waitQuote(r.request.id);
      assert.ok(q, `attacker request ${round + 1} is quoted`);
      await env.take(r.boardSecret, r.request, q, randomBytes(32).toString("hex")); // no such lock anywhere
      await sleep(300);
      await tick();
    }
    assert.equal((await env.evm.locks()).length, 0, "nobody locked anything on Ethereum");
    assert.equal(env.ice.state.locks.size, 0, "nobody locked anything on IceRoot");

    const honest = async (tag) => {
      const r = await env.request({ side: "sell", rootAmount: 5_000n * ROOT, userIce: await freshIce(), userEvm: freshEvm(), hashLock: newSecret().hashLock });
      const q = await env.waitQuote(r.request.id, 3000);
      if (!q) assert.ok(logs.some((l) => l.includes(r.request.id.slice(0, 8)) && /not enough ETH/.test(l)), `${tag}: refused for lack of inventory`);
      return q;
    };
    assert.equal(await honest("now"), null, "an honest 5 000 ROOT request (0.49 ETH) gets no quote");

    // Two days later, after many ticks, the reservations are still there.
    await env.advance(2 * 24 * 3600);
    env.ice.mine(2 * 24 * 450);
    await tick(3);
    const stuck = Object.values(env.resolver.state).filter((e) => e.userLock && !e.done && !e.released);
    assert.equal(stuck.length, 2, "both fake swaps are still open and committed");
    assert.match(stuck[0].waiting, /not on chain/);
    assert.equal(await honest("2 days later"), null, "still no quote two days later");

    // And after a restart (the state file keeps them).
    await env.restart();
    await tick(2);
    assert.equal(await honest("after restart"), null, "still no quote after a restart");
    console.log("inventory held by two fake takes, two days and one restart later; attacker spent nothing");
  } finally {
    await env.close();
  }
});
