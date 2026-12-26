// Runs the model checker over the suites of configurations and writes results/.
//
//   node audit3/model/run.mjs list                 the suites and their runs
//   node audit3/model/run.mjs one '<json config>'  one configuration, with traces
//   node audit3/model/run.mjs suite <name>...      the named suites (bounds, relays, liveness, e2e, lag)
//
// A "bound" run bisects one environment budget (in ticks) for the smallest value at which a target
// property is violated. Budgets are monotone (a larger budget only adds behaviours: the same
// argument as the checker's subsumption), so bisection is exact at the model's resolution.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { makeConfig, describe } from "./config.mjs";
import { check, renderTrace } from "./checker.mjs";

const OUT = new URL("./results/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

// Finality lag fixed at 4 units (100 blocks at Q = 600 s) in the sweeps; the "lag" suite re-checks
// every bound with the lag free in 50..100 blocks.
const FIX = { lagMinBlocks: 100, lagMaxBlocks: 90 };

export const SUITES = {
  bounds: [
    { id: "B1", what: "BUY, adversarial user: IceRoot block-production stall", base: { flow: "buy", adversary: "user", ...FIX }, param: "stallSec", max: 48, target: ["S1-resolver", "S3"] },
    { id: "B2", what: "BUY, adversarial user: finality stall", base: { flow: "buy", adversary: "user", ...FIX }, param: "finStallSec", max: 36, target: ["S1-resolver", "S3"] },
    { id: "B3", what: "BUY, adversarial user: censorship of the resolver's Ethereum claim", base: { flow: "buy", adversary: "user", ...FIX }, param: "evmCensSec", max: 48, target: ["S1-resolver"] },
    { id: "B4", what: "BUY, adversarial user: resolver downtime", base: { flow: "buy", adversary: "user", ...FIX }, param: "downSec", max: 48, target: ["S1-resolver"] },
    { id: "B5", what: "BUY, adversarial resolver: censorship of the user's IceRoot claim", base: { flow: "buy", adversary: "resolver", ...FIX }, param: "iceCensSec", max: 24, target: ["S1-user", "S2"] },
    { id: "B6", what: "BUY, adversarial resolver: user downtime", base: { flow: "buy", adversary: "resolver", ...FIX }, param: "downSec", max: 48, target: ["S1-user", "S2"] },
    { id: "B7", what: "SELL, adversarial resolver: censorship of the user's Ethereum claim", base: { flow: "sell", adversary: "resolver", ...FIX }, param: "evmCensSec", max: 18, target: ["S1-user", "S2"] },
    { id: "B8", what: "SELL, adversarial user: censorship of the resolver's IceRoot claim", base: { flow: "sell", adversary: "user", ...FIX }, param: "iceCensSec", max: 36, target: ["S1-resolver", "S3"] },
    { id: "B9", what: "SELL, adversarial user: resolver downtime", base: { flow: "sell", adversary: "user", ...FIX }, param: "downSec", max: 36, target: ["S1-resolver", "S3"] },
    { id: "B10", what: "SELL, adversarial user: IceRoot stall", base: { flow: "sell", adversary: "user", ...FIX }, param: "stallSec", max: 48, target: ["S1-resolver", "S3"] },
    { id: "B11", what: "SELL, adversarial user: finality stall", base: { flow: "sell", adversary: "user", ...FIX }, param: "finStallSec", max: 30, target: ["S1-resolver", "S3"] },
    { id: "B12", what: "SELL, adversarial resolver: user downtime", base: { flow: "sell", adversary: "resolver", ...FIX }, param: "downSec", max: 18, target: ["S1-user", "S2"] },
    { id: "B13", what: "BUY, adversarial resolver, user offline up to 2 h: censorship of the user's IceRoot claim", base: { flow: "buy", adversary: "resolver", downSec: 7200, ...FIX }, param: "iceCensSec", max: 12, target: ["S1-user", "S2"] },
  ],
  relays: [
    { id: "R1", what: "BUY, adversarial user runs 1 of the resolver's 2 relays (listed last), no outage", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, ...FIX } },
    { id: "R2", what: "SELL, adversarial user runs 1 of the resolver's 2 relays, no outage", cfg: { flow: "sell", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, ...FIX } },
    { id: "R3", what: "SELL, adversarial user runs 1 of 2 relays, honest relays out for one tick", cfg: { flow: "sell", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, outageSec: 600, ...FIX } },
    { id: "R4", what: "BUY, adversarial user runs 1 of 2 relays, honest relays out for one tick", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, outageSec: 600, ...FIX } },
    { id: "R5", what: "SELL, adversarial resolver runs 1 of the user's 2 relays", cfg: { flow: "sell", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: false }, ...FIX } },
    { id: "R6", what: "BUY, adversarial resolver runs 1 of the user's 2 relays", cfg: { flow: "buy", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: false }, ...FIX } },
    { id: "R7", what: "BUY, adversarial resolver runs the user's only relay (testnet configuration)", cfg: { flow: "buy", adversary: "resolver", relays: { k: 1, adv: 1 }, ...FIX } },
    { id: "R8", what: "SELL, adversarial user runs the resolver's only relay", cfg: { flow: "sell", adversary: "user", relays: { k: 1, adv: 1 }, ...FIX } },
    { id: "R9", what: "BUY, adversarial resolver; honest relay status 15 blocks stale (accepted: < 120 s)", cfg: { flow: "buy", adversary: "resolver", staleBlocks: 15, ...FIX } },
    { id: "R10", what: "SELL, adversarial user; honest relay status 15 blocks stale", cfg: { flow: "sell", adversary: "user", staleBlocks: 15, ...FIX } },
    { id: "R11", what: "SELL, adversarial user runs 1 of the resolver's 2 relays, listed FIRST", cfg: { flow: "sell", adversary: "user", relays: { k: 2, adv: 1, advFirst: true }, ...FIX } },
    { id: "R12", what: "BUY, adversarial resolver runs the user's first relay (keySigner's m.ice)", cfg: { flow: "buy", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: true }, ...FIX } },
    { id: "R13", what: "BUY, adversarial user runs 1 of the resolver's 2 relays, listed first", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: true }, ...FIX } },
    { id: "R14", what: "SELL, adversarial resolver runs the user's first relay", cfg: { flow: "sell", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: true }, ...FIX } },
    { id: "S1", what: "SELL, adversarial user: one funding step slower than stepTimeoutMs", cfg: { flow: "sell", adversary: "user", slowSteps: 1, ...FIX } },
    { id: "S2", what: "BUY, adversarial user: one funding step slower than stepTimeoutMs", cfg: { flow: "buy", adversary: "user", slowSteps: 1, ...FIX } },
    { id: "S3", what: "SELL, both honest: restart from .bak right after funding, lock 20 min in the pool", cfg: { flow: "sell", adversary: "none", bakRestarts: 1, evmDelaySec: 1200, ...FIX } },
    { id: "S4", what: "BUY, both honest: restart from .bak right after funding, lock 20 min in the pool", cfg: { flow: "buy", adversary: "none", bakRestarts: 1, iceDelaySec: 1200, ...FIX } },
  ],
  // The relay configurations with the model following patches/ (cfg.patched: every claim/refund is
  // built once per relay that answers; the funding step guarded; .bak refused while a send is open).
  patched: [
    { id: "P1", what: "R1 with patches: BUY, user runs 1 of the resolver's 2 relays", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, patched: true, ...FIX } },
    { id: "P1f", what: "R1 with patches, the user's relay listed first", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: true }, patched: true, ...FIX } },
    { id: "P3", what: "R3 with patches: SELL, 1 of 2 relays, honest relays out for one tick", cfg: { flow: "sell", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, outageSec: 600, patched: true, ...FIX } },
    { id: "P4", what: "R4 with patches: BUY, 1 of 2 relays, honest relays out for one tick", cfg: { flow: "buy", adversary: "user", relays: { k: 2, adv: 1, advFirst: false }, outageSec: 600, patched: true, ...FIX } },
    { id: "P5", what: "R5 with patches: SELL, resolver runs 1 of the user's 2 relays", cfg: { flow: "sell", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: false }, patched: true, ...FIX } },
    { id: "P5f", what: "R5 with patches, the resolver's relay listed first", cfg: { flow: "sell", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: true }, patched: true, ...FIX } },
    { id: "P10", what: "R10 with patches: SELL, honest relay status 15 blocks stale", cfg: { flow: "sell", adversary: "user", staleBlocks: 15, patched: true, ...FIX } },
    { id: "P11", what: "R11 with patches: SELL, the user's relay listed first", cfg: { flow: "sell", adversary: "user", relays: { k: 2, adv: 1, advFirst: true }, patched: true, ...FIX } },
    { id: "P12", what: "R12 with patches: BUY, the resolver runs the user's first relay", cfg: { flow: "buy", adversary: "resolver", relays: { k: 2, adv: 1, advFirst: true }, patched: true, ...FIX } },
    { id: "PS1", what: "S1 with patches: SELL, a slow funding step", cfg: { flow: "sell", adversary: "user", slowSteps: 1, patched: true, ...FIX } },
    { id: "PS2", what: "S2 with patches: BUY, a slow funding step", cfg: { flow: "buy", adversary: "user", slowSteps: 1, patched: true, ...FIX } },
    { id: "PS3", what: "S3 with patches: SELL, restart from .bak with the lock in the pool", cfg: { flow: "sell", adversary: "none", bakRestarts: 1, evmDelaySec: 1200, patched: true, ...FIX } },
    { id: "PG2", what: "G2 with patches: SELL, 3-block reorganization", cfg: { flow: "sell", adversary: "resolver", reorgDepth: 3, reorgs: 1, patched: true, ...FIX } },
    { id: "PG4", what: "G4 with patches: BUY, 12-block reorganization", cfg: { flow: "buy", adversary: "user", reorgDepth: 12, reorgs: 1, patched: true, ...FIX } },
    { id: "PG6", what: "G6 with patches: SELL honest, 3-block reorganization", cfg: { flow: "sell", adversary: "none", reorgDepth: 3, reorgs: 1, patched: true, ...FIX } },
    { id: "PG8", what: "G8 with patches: BUY honest, 12-block reorganization", cfg: { flow: "buy", adversary: "none", reorgDepth: 12, reorgs: 1, patched: true, ...FIX } },
    { id: "PG10", what: "G10 with patches: BUY, 1-block reorganization drops the user's refund", cfg: { flow: "buy", adversary: "resolver", reorgDepth: 1, reorgs: 1, patched: true, ...FIX } },
    { id: "PG9", what: "G9 with patches: SELL, 1-block reorganization drops the resolver's refund", cfg: { flow: "sell", adversary: "user", reorgDepth: 1, reorgs: 1, patched: true, ...FIX } },
  ],
  // Ethereum reorganizations (r6): depth in blocks, at or just below each depth the code waits for.
  reorg: [
    { id: "G1", what: "SELL, adversarial resolver: one reorganization of 2 blocks (client waits 3)", cfg: { flow: "sell", adversary: "resolver", reorgDepth: 2, reorgs: 1, ...FIX } },
    { id: "G2", what: "SELL, adversarial resolver: one reorganization of 3 blocks (= client minConfirmations)", cfg: { flow: "sell", adversary: "resolver", reorgDepth: 3, reorgs: 1, ...FIX } },
    { id: "G3", what: "BUY, adversarial user: one reorganization of 11 blocks (resolver waits 12)", cfg: { flow: "buy", adversary: "user", reorgDepth: 11, reorgs: 1, ...FIX } },
    { id: "G4", what: "BUY, adversarial user: one reorganization of 12 blocks (= resolver minConfirmations)", cfg: { flow: "buy", adversary: "user", reorgDepth: 12, reorgs: 1, ...FIX } },
    { id: "G5", what: "SELL, both honest: two reorganizations of 2 blocks", cfg: { flow: "sell", adversary: "none", reorgDepth: 2, reorgs: 2, ...FIX } },
    { id: "G6", what: "SELL, both honest: one reorganization of 3 blocks (client 'completed' at 3)", cfg: { flow: "sell", adversary: "none", reorgDepth: 3, reorgs: 1, ...FIX } },
    { id: "G7", what: "BUY, both honest: two reorganizations of 11 blocks", cfg: { flow: "buy", adversary: "none", reorgDepth: 11, reorgs: 2, ...FIX } },
    { id: "G8", what: "BUY, both honest: one reorganization of 12 blocks (resolver claim final at 12)", cfg: { flow: "buy", adversary: "none", reorgDepth: 12, reorgs: 1, ...FIX } },
    { id: "G9", what: "SELL, adversarial user never claims: one 1-block reorganization (refund final at depth 1)", cfg: { flow: "sell", adversary: "user", reorgDepth: 1, reorgs: 1, ...FIX } },
    { id: "G10", what: "BUY, adversarial resolver never locks: one 1-block reorganization (the user's refund)", cfg: { flow: "buy", adversary: "resolver", reorgDepth: 1, reorgs: 1, ...FIX } },
    { id: "G11", what: "BUY, both honest, r5 behaviour: one 1-block reorganization drops the resolver's claim", cfg: { flow: "buy", adversary: "none", reorgDepth: 1, reorgs: 1, version: "r5", ...FIX } },
    { id: "G12", what: "SELL, adversarial resolver, mainnet page (64 confirmations): reorganization of 63 blocks", cfg: { flow: "sell", adversary: "resolver", reorgDepth: 63, reorgs: 1, userMinConf: 64, ...FIX } },
    { id: "G13", what: "SELL, adversarial resolver, mainnet page (64 confirmations): reorganization of 64 blocks", cfg: { flow: "sell", adversary: "resolver", reorgDepth: 64, reorgs: 1, userMinConf: 64, ...FIX } },
    { id: "G14", what: "BUY, adversarial user: 11-block reorganization plus an IceRoot stall of 5.33 h (B1 bound)", cfg: { flow: "buy", adversary: "user", reorgDepth: 11, reorgs: 1, stallSec: 19200, ...FIX } },
  ],
  liveness: [
    { id: "L1a", what: "SELL, both honest, delays 10 min, outage 1 h, downtime 1 h each, TAKE droppable", cfg: { flow: "sell", adversary: "none", outageSec: 3600, downSec: 3600 } },
    { id: "L1b", what: "BUY, both honest, delays 10 min, outage 1 h, downtime 1 h each", cfg: { flow: "buy", adversary: "none", outageSec: 3600, downSec: 3600 } },
    { id: "L1c", what: "SELL, both honest: censorship of IceRoot transactions", base: { flow: "sell", adversary: "none", ...FIX }, param: "iceCensSec", max: 72, target: ["L1-mixed", "L1-stuck"] },
    { id: "L1d", what: "BUY, both honest: censorship of IceRoot transactions", base: { flow: "buy", adversary: "none", ...FIX }, param: "iceCensSec", max: 72, target: ["L1-mixed", "L1-stuck"] },
    { id: "L1e", what: "BUY, both honest: IceRoot stall", base: { flow: "buy", adversary: "none", ...FIX }, param: "stallSec", max: 96, target: ["L1-mixed", "L1-stuck"] },
    { id: "L1f", what: "SELL, both honest: Ethereum censorship", base: { flow: "sell", adversary: "none", ...FIX }, param: "evmCensSec", max: 36, target: ["L1-mixed", "L1-stuck"] },
    { id: "L1g", what: "SELL, both honest: first lock lands 10 min after the quote", cfg: { flow: "sell", adversary: "none", firstLockDelaySec: 600 } },
  ],
  e2e: [
    { id: "E1", what: "e2e timing, BUY, adversarial user: IceRoot stall", base: { profile: "e2e", flow: "buy", adversary: "user", lagMinBlocks: 10, lagMaxBlocks: 10 }, param: "stallSec", max: 30, target: ["S1-resolver"] },
    { id: "E2", what: "e2e timing, BUY, adversarial resolver: censorship of the user's IceRoot claim", base: { profile: "e2e", flow: "buy", adversary: "resolver", lagMinBlocks: 10, lagMaxBlocks: 10 }, param: "iceCensSec", max: 10, target: ["S1-user", "S2"] },
    { id: "E3", what: "e2e timing, SELL, adversarial resolver: censorship of the user's Ethereum claim", base: { profile: "e2e", flow: "sell", adversary: "resolver", lagMinBlocks: 10, lagMaxBlocks: 10 }, param: "evmCensSec", max: 10, target: ["S1-user", "S2"] },
    { id: "E3b", what: "e2e timing, SELL, adversarial resolver, user offline up to 30 min: censorship of the user's Ethereum claim", base: { profile: "e2e", flow: "sell", adversary: "resolver", downSec: 1800, lagMinBlocks: 10, lagMaxBlocks: 10 }, param: "evmCensSec", max: 15, target: ["S1-user", "S2"] },
    { id: "E4", what: "e2e timing, SELL, adversarial user: censorship of the resolver's IceRoot claim", base: { profile: "e2e", flow: "sell", adversary: "user", lagMinBlocks: 10, lagMaxBlocks: 10 }, param: "iceCensSec", max: 30, target: ["S1-resolver"] },
  ],
};

function runOne(o, target = null) {
  const c = makeConfig({ maxStates: 7_000_000, ...o });
  const r = check(c, { stopAt: target });
  const viol = Object.fromEntries(Object.entries(r.violations).map(([k, v]) => [k, { count: v.count, trace: v.trace ? renderTrace(v.trace) : null, steps: v.trace?.length }]));
  return { config: describe(c), notes: c.notes, states: r.states, subsumed: r.subsumed, depth: r.depth, complete: r.complete, ms: r.ms, stoppedEarly: !!(target && Object.keys(r.violations).some((v) => target.includes(v))), violations: viol, outcomes: r.outcomes };
}

function bisect(spec) {
  const Q = makeConfig(spec.base).Q;
  const probes = [];
  const probe = (ticks) => {
    const o = { ...spec.base, [spec.param]: ticks * Q };
    const r = runOne(o, spec.target);
    const bad = Object.keys(r.violations).filter((v) => spec.target.includes(v));
    probes.push({ ticks, seconds: ticks * Q, states: r.states, ms: r.ms, violated: bad, result: r });
    console.log(`  ${spec.id} ${spec.param}=${ticks * Q}s: ${bad.length ? `VIOLATED ${bad.join(",")}` : "holds"} (${r.states} states, ${r.ms} ms${r.stoppedEarly ? ", stopped at the first violation" : ""})`);
    return bad.length > 0;
  };
  let lo = 0, hi = spec.max;
  if (probe(lo)) return { holdsUpTo: null, firstViolation: 0, probes, Q };
  if (!probe(hi)) return { holdsUpTo: hi * Q, firstViolation: null, probes, Q };
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (probe(mid)) hi = mid;
    else lo = mid;
  }
  return { holdsUpTo: lo * Q, firstViolation: hi * Q, probes, Q };
}

function runSuite(name) {
  // Resumable: ids already in results/<name>.json are kept (delete the file to start over).
  const file = `${OUT}${name}.json`;
  const res = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).filter((x) => SUITES[name].some((y) => y.id === x.id)) : [];
  for (const spec of SUITES[name]) {
    if (res.some((x) => x.id === spec.id)) continue;
    console.log(`${spec.id}: ${spec.what}`);
    const t0 = Date.now();
    let out;
    if (spec.param) {
      const b = bisect(spec);
      const v = b.probes.find((p) => p.seconds === b.firstViolation);
      out = { ...spec, kind: "bound", Q: b.Q, holdsUpTo: b.holdsUpTo, firstViolation: b.firstViolation, statesTotal: b.probes.reduce((a, p) => a + p.states, 0), probes: b.probes.map((p) => ({ seconds: p.seconds, states: p.states, ms: p.ms, complete: p.result.complete, stoppedEarly: p.result.stoppedEarly, violated: p.violated, config: p.result.config })), counterexample: v ? Object.fromEntries(Object.entries(v.result.violations).filter(([k]) => spec.target.includes(k))) : null };
    } else {
      const r = runOne(spec.cfg);
      console.log(`  ${r.states} states, ${r.ms} ms, outcomes ${JSON.stringify(r.outcomes)}`);
      out = { ...spec, kind: "single", ...r };
    }
    out.wallMs = Date.now() - t0;
    res.push(out);
    writeFileSync(`${OUT}${name}.json`, JSON.stringify(res, null, 1));
  }
  return res;
}

/** Re-checks each bound of the "bounds" suite with the finality lag free (50..100 blocks). */
function lagSuite() {
  const b = JSON.parse(readFileSync(`${OUT}bounds.json`, "utf8"));
  const res = [];
  for (const x of b) {
    const base = { ...x.base, lagMinBlocks: 70, lagMaxBlocks: 90 };
    const rows = [];
    for (const sec of [x.holdsUpTo, x.firstViolation].filter((v) => v != null)) {
      const r = runOne({ ...base, [x.param]: sec }, x.target);
      const bad = Object.keys(r.violations).filter((v) => x.target.includes(v));
      console.log(`  ${x.id} lag 50-100 ${x.param}=${sec}s: ${bad.length ? `VIOLATED ${bad}` : "holds"} (${r.states} states)`);
      rows.push({ seconds: sec, states: r.states, ms: r.ms, complete: r.complete, violated: bad });
    }
    res.push({ id: x.id, what: x.what, param: x.param, rows });
    writeFileSync(`${OUT}lag.json`, JSON.stringify(res, null, 1));
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "list") for (const [n, s] of Object.entries(SUITES)) console.log(n, s.map((x) => x.id).join(" "));
else if (cmd === "one") {
  const r = runOne(JSON.parse(args[0]));
  console.log(r.config, "\nstates", r.states, "subsumed", r.subsumed, "ms", r.ms, "complete", r.complete, "\noutcomes", r.outcomes);
  for (const [k, v] of Object.entries(r.violations)) console.log(`\n## ${k} (${v.count} states)\n${v.trace}`);
} else if (cmd === "suite") for (const n of args) n === "lag" ? lagSuite() : runSuite(n);
else console.log("usage: run.mjs list | one '<json>' | suite <bounds|relays|liveness|e2e|lag>...");
