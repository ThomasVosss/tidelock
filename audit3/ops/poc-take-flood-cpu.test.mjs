// HIGH (availability). Board events cost the resolver far more CPU than they cost the sender:
//   1. RelayPool.#onMessage runs verifyEvent (a Schnorr verification, about 1 ms in JS) BEFORE the
//      duplicate check. A relay that sends the same valid event again and again costs the
//      resolver one verification per copy, and the attacker nothing.
//   2. onTake (src/resolver/bot.mjs) calls readTake for every open quote, and readTake -> body()
//      verifies the event's signature again each time. One TAKE tagged with the resolver's board
//      key (anyone can tag it, no proof of work) costs one verification per open quote.
// All of it runs on the event loop that also runs the tick, so a flood of TAKEs stalls quoting,
// locking and claiming. Measured here with 20 open quotes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, iceAddress, newSecret, ROOT, sleep } from "../../test/helpers/resolver-harness.mjs";
import { startRelay } from "../../src/relay/server.mjs";
import { newBoardKey, signEvent } from "../../src/board/nostr.mjs";
import { KIND, TOPIC } from "../../src/board/events.mjs";
import { hostileRelay, measureLoop, say } from "./_lib.mjs";

const takeFor = (boardKey, i) => signEvent(newBoardKey(), { kind: KIND.TAKE, tags: [["t", TOPIC], ["p", boardKey]], content: JSON.stringify({ v: 1, requestId: "00".repeat(32), quoteId: "11".repeat(32), lockId: `${i}`.padStart(64, "0") }) });

async function drain(evil, kind, events) {
  // Wait until the resolver's loop has worked through everything (no stall for 300 ms).
  return measureLoop(async () => {
    await evil.flood(kind, events, { batch: 200 });
    let last = performance.now();
    for (;;) {
      await sleep(50);
      const now = performance.now();
      if (now - last < 80) {
        await sleep(300);
        if (performance.now() - now < 400) break;
      }
      last = now;
    }
  });
}

test("TAKE and replay floods: CPU per event grows with open quotes; duplicates are verified each time", { timeout: 300_000 }, async () => {
  const evil = await hostileRelay();
  const relay = await startRelay({ port: 0 });
  const env = await setup({ relay, config: { board: { relays: [relay.url, evil.url] } } });
  try {
    await sleep(500);
    const bk = env.resolver.boardKey;
    const N = 300;
    const base = await drain(evil, KIND.TAKE, Array.from({ length: N }, (_, i) => takeFor(bk, i)));
    say(`0 open quotes: ${N} TAKEs drained in ${base.wallMs} ms, longest loop stall ${base.loopMaxMs} ms`);

    for (let i = 0; i < 20; i++) {
      const userIce = await iceAddress((0x20 + i).toString(16).repeat(32).slice(0, 64));
      env.ice.setBalance(userIce, 1000n * ROOT);
      const r = await env.request({ side: "sell", rootAmount: 20n * ROOT, userIce, userEvm: env.evm.accounts[2 + (i % 18)], hashLock: newSecret().hashLock });
      await env.waitQuote(r.request.id, 4000);
      await sleep(300);
    }
    const open = Object.values(env.resolver.state).filter((e) => !e.done && !e.userLock).length;
    const loaded = await drain(evil, KIND.TAKE, Array.from({ length: N }, (_, i) => takeFor(bk, N + i)));
    say(`${open} open quotes: ${N} TAKEs drained in ${loaded.wallMs} ms, longest loop stall ${loaded.loopMaxMs} ms (${(loaded.wallMs / N).toFixed(1)} ms per TAKE)`);

    // A tick started during the flood waits for the event loop.
    const flood = Array.from({ length: N }, (_, i) => takeFor(bk, 2 * N + i));
    const t0 = performance.now();
    const f = evil.flood(KIND.TAKE, flood, { batch: 300 });
    await sleep(5);
    await env.resolver.tick();
    const tickMs = Math.round(performance.now() - t0);
    await f;
    say(`a tick started during the flood took ${tickMs} ms`);

    const one = takeFor(bk, 999_999);
    const replay = await drain(evil, KIND.TAKE, Array.from({ length: 2000 }, () => one));
    say(`one valid TAKE replayed 2000 times: ${replay.wallMs} ms of resolver work (each copy verified before the duplicate check)`);

    assert.ok(open >= 15, "open quotes were made");
    assert.ok(loaded.wallMs > 4 * base.wallMs, "the cost of a TAKE grows with the number of open quotes");
    assert.ok(replay.wallMs > 1000, "duplicates of one event cost a full verification each");
  } finally {
    evil.close();
    await env.close();
  }
});
