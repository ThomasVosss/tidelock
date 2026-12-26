// Property-based fuzzer of the resolver (src/resolver/bot.mjs: onRequest, onTake, findUserLock,
// handleSell, handleBuy, tick), driven through the harness of test/helpers/resolver-harness.mjs.
//
//   node --test audit2/fuzz/resolver-fuzz.test.mjs
//   FUZZ_SEED=99 FUZZ_RUNS=200 node --test audit2/fuzz/resolver-fuzz.test.mjs
//   FUZZ_STRICT=1 ...    fail on every violation, including the ones findings.md already reports
//
// Invariants (lib/resolver-world.mjs, check()): at most one resolver lock per hash lock; a resolver
// lock only against a user lock that is correct, final and long enough on the HONEST chains and was
// made within the quote's window; once the secret is public the resolver claims the user's lock
// while it can (one tick of grace); commitments never exceed the balance and never outlive their
// swap; tick() never throws, never hangs; after the drain the resolver was paid for every lock the
// user claimed and took back every lock of its own.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { genRun, runTrace, world } from "./lib/resolver-world.mjs";
import { runSeed } from "./lib/prng.mjs";

const BASE = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 40);
const STRICT = !!process.env.FUZZ_STRICT;
const CASES = new URL("./cases/", import.meta.url).pathname;

export const KNOWN = new Set([
  "double-lock", // F-7 (crash with the lock in the mempool), F-8 (an older state file)
  "restart-crash-truncated", // F-11
  "claim-blocked-by-relay", // F-9
  "commit-stuck", // F-10
  "lock-after-quote-window", // F-12
  "resolver-loss", // follows from F-9 in the same run
  "own-lock-not-refunded", // follows from F-8 (a lock the state file forgot)
]);

test(`resolver fuzz: ${RUNS} runs, base seed ${BASE}`, { timeout: 6 * 3600_000 }, async () => {
  console.log(`resolver fuzz: base seed ${BASE}, ${RUNS} runs (reproduce: FUZZ_SEED=${BASE} FUZZ_RUNS=${RUNS})`);
  const byKind = new Map();
  const unknown = [];
  let steps = 0, ticks = 0, restarts = 0, requests = 0, quoted = 0;
  const t0 = performance.now();
  for (let i = 0; i < RUNS; i++) {
    const seed = runSeed(BASE, i);
    const run = genRun(seed);
    const res = await runTrace(run);
    steps += res.steps;
    ticks += res.ticks;
    restarts += res.restarts;
    requests += res.requests;
    quoted += res.quoted;
    for (const v of res.violations) {
      const outOfModel = v.relays === "all-collude";
      const key = outOfModel ? `${v.kind} [all relays colluding]` : v.kind;
      const e = byKind.get(key) ?? { n: 0, seeds: [], sample: v };
      e.n++;
      if (e.seeds.length < 5) e.seeds.push(seed);
      byKind.set(key, e);
      if (!outOfModel && !KNOWN.has(v.kind)) unknown.push({ seed, v });
      if (!outOfModel && e.n === 1) {
        mkdirSync(CASES, { recursive: true });
        writeFileSync(`${CASES}resolver-${v.kind}-${seed}.json`, JSON.stringify({ kind: v.kind, run }, null, 1));
      }
    }
    if ((i + 1) % 10 === 0) console.log(`  ${i + 1}/${RUNS} runs, ${steps} steps, ${ticks} ticks, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
  console.log(`\nresolver fuzz done: ${RUNS} runs, ${steps} steps, ${ticks} ticks, ${restarts} restarts, ${requests} requests (${quoted} quoted), ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  for (const [k, e] of [...byKind].sort()) console.log(`  ${k}: ${e.n}, seeds ${e.seeds.join(", ")}\n      e.g. step ${e.sample.step}, relays ${e.sample.relays ?? "-"}: ${e.sample.detail}`);
  if (STRICT) assert.equal(byKind.size, 0, "violations found");
  assert.deepEqual(unknown.slice(0, 5), [], "violations of a kind not in findings.md");
});

after(async () => {
  const W = await world();
  W.proxies.forEach((p) => p.server.close());
  await W.env.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500); // the board pool reconnects otherwise
});
