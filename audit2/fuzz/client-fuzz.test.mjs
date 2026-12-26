// Property-based fuzzer of the user's client: advance() for SELL and BUY (src/client/swap.mjs).
//
//   node --test audit2/fuzz/client-fuzz.test.mjs
//   FUZZ_SEED=1234 FUZZ_RUNS=3000 node --test audit2/fuzz/client-fuzz.test.mjs
//   FUZZ_STRICT=1 ...    fail on every violation, including the ones findings.md already reports
//
// Each run is generated from a seed (printed), executed against a real escrow on an in-process EVM
// and an honest IceRoot model behind three relays that are, step by step, honest, stale, lying,
// colluding or failing. See lib/client-world.mjs for the invariants. A run that breaks one is shrunk
// (steps deleted while the violation stays) and saved under cases/client-<kind>-<seed>.json;
// client-cases.test.mjs replays every saved case.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { genRun, runTrace, shrink, wallClock } from "./lib/client-world.mjs";
import { runSeed } from "./lib/prng.mjs";

const BASE = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 400);
const STRICT = !!process.env.FUZZ_STRICT;
const SAVE = process.env.FUZZ_SAVE !== "0";
const CASES = new URL("./cases/", import.meta.url).pathname;

// Violation kinds that findings.md reports (with the relay tag under which they are real). Anything
// else fails the test.
export const KNOWN = new Set([
  "resend-blocked-by-relay", // F-2: once the secret is out, a faulty IceRoot relay blocks the claim re-send
  "resend-missing", // F-1: secretOut lost when advance throws after the claim is broadcast
  "refund-not-resent", // F-4: a dropped refund is never sent again
  "refund-blocked", // F-3: BUY refund blocked by relay 0 (findResolverLock throws)
  "refund-blocked-by-relay", // F-5: SELL refund needs every relay to agree
  "refund-not-offered-by-relay", // F-5
  "throw-escapes", // F-3: relay faults escape advance()
  "loss", // follows from F-1 / F-2 in the same run
  "refund-unreachable", // follows from F-4
]);
// Violations that only appear when every relay tells the same lie, or every relay is equally stale:
// outside the trust model (a set of relays that agree is the chain, for the client), counted apart.
const OUT_OF_MODEL = new Set(["all-collude"]);
// Not a software fault: the user did not come back while the claim could still land.
const NOT_A_FAULT = new Set(["loss-user-away", "loss-dropped-claims"]);

test(`client fuzz: ${RUNS} runs, base seed ${BASE}`, { timeout: 6 * 3600_000 }, async () => {
  console.log(`client fuzz: base seed ${BASE}, ${RUNS} runs (reproduce: FUZZ_SEED=${BASE} FUZZ_RUNS=${RUNS})`);
  const byKind = new Map();
  const unknown = [];
  let steps = 0, leaks = 0, sells = 0;
  const t0 = wallClock();
  const savedKinds = new Set();
  for (let i = 0; i < RUNS; i++) {
    const seed = runSeed(BASE, i);
    const run = genRun(seed);
    const res = await runTrace(run);
    steps += res.steps;
    if (res.leaked) leaks++;
    if (run.side === "sell") sells++;
    const kinds = new Set();
    for (const v of res.violations) {
      const outOfModel = OUT_OF_MODEL.has(v.relays) || NOT_A_FAULT.has(v.kind);
      const key = NOT_A_FAULT.has(v.kind) ? `${v.kind} [not a fault]` : outOfModel ? `${v.kind} [all relays colluding]` : v.kind;
      const e = byKind.get(key) ?? { n: 0, seeds: [], sample: v, side: new Set() };
      e.n++;
      e.side.add(run.side);
      if (e.seeds.length < 5 && !e.seeds.includes(seed)) e.seeds.push(seed);
      byKind.set(key, e);
      if (!outOfModel) kinds.add(v.kind);
      if (!outOfModel && !KNOWN.has(v.kind)) unknown.push({ seed, v });
    }
    // shrink and keep the first case of each kind (a primary kind, not one that follows from it)
    if (SAVE) {
      for (const k of kinds) {
        if (savedKinds.has(k) || ["loss", "refund-unreachable"].includes(k) && kinds.size > 1) continue;
        savedKinds.add(k);
        const small = await shrink(run, k);
        mkdirSync(CASES, { recursive: true });
        const file = `${CASES}client-${k}-${seed}.json`;
        if (!existsSync(file)) writeFileSync(file, JSON.stringify({ kind: k, run: small }, null, 1));
        console.log(`  saved ${k}: seed ${seed}, shrunk ${run.steps.length} -> ${small.steps.length} steps`);
      }
    }
    if ((i + 1) % 50 === 0) console.log(`  ${i + 1}/${RUNS} runs, ${steps} steps, ${((wallClock() - t0) / 1000).toFixed(0)} s`);
  }
  console.log(`\nclient fuzz done: ${RUNS} runs (${sells} sell, ${RUNS - sells} buy), ${steps} steps, secret revealed in ${leaks} runs, ${((wallClock() - t0) / 1000).toFixed(0)} s`);
  for (const [k, e] of [...byKind].sort()) console.log(`  ${k}: ${e.n} (${[...e.side].join("/")}), seeds ${e.seeds.join(", ")}\n      e.g. step ${e.sample.step}, relays ${e.sample.relays ?? "-"}: ${e.sample.detail}`);
  if (STRICT) assert.equal(byKind.size, 0, "violations found");
  assert.deepEqual(unknown.slice(0, 5), [], "violations of a kind not in findings.md");
});
