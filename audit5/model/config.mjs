// Configuration of the model: the protocol's timing (DEFAULT_TIMING or the e2e timing), turned into
// the model's discrete units, and the bounds on the environment and the adversary.
//
// Units
//   time:   one tick = Q seconds (both chains share real time).
//   height: one unit = Q/24 IceRoot blocks, so an IceRoot tick adds 3 units (8 s blocks, nominal),
//           2 units (12 s blocks, 1.5x slower) or 0 units (a stall tick).
// Every protocol constant is converted with an explicit rounding direction; `notes` lists the
// constants that are not exact multiples of the unit, so a result can be read with its resolution.
import { DEFAULT_TIMING } from "../../src/protocol.mjs";

/** The e2e timing of scripts/e2e.mjs (blockRateFactor is not overridden there: 1.5 by default). */
export const E2E_TIMING = Object.freeze({
  ...DEFAULT_TIMING,
  blockSeconds: 8, iceLongBlocks: 900, iceShortBlocks: 300, evmLongSeconds: 4 * 3600, evmShortSeconds: 2400, stallSeconds: 0,
  safetySeconds: 1800, revealMarginSeconds: 600, finalityMarginBlocks: 5, orderLockWindowSeconds: 600,
});

export const PROFILES = {
  default: { timing: DEFAULT_TIMING, minLockBlocks: 900, userMinConf: 3, resolverMinConf: 12, quoteTtl: 300, Q: 600 },
  e2e: { timing: E2E_TIMING, minLockBlocks: 10, userMinConf: 1, resolverMinConf: 1, quoteTtl: 120, Q: 120 },
};

/**
 * Builds a model configuration. `o` overrides any field:
 *   flow: "sell" | "buy"; adversary: "user" | "resolver" | "none" (both honest, for L1)
 *   profile: "default" | "e2e"; Q: tick seconds; timing: partial override of the protocol timing
 *   Environment bounds (all budgets are totals over the run):
 *     stallSec      IceRoot block-production stall (no blocks), total seconds
 *     slow          true: IceRoot block time anywhere in [8 s, 12 s] each tick; false: 8 s only
 *     finStallSec   finality stall (finalized height frozen beyond the normal lag), total seconds
 *     lagMinBlocks, lagMaxBlocks   normal finality lag (tip - finalized), blocks
 *     iceDelaySec   longest time an honest party's IceRoot transaction waits for a block (>= 1 tick)
 *     iceCensSec    extra censorship budget against the honest party's IceRoot transactions
 *     evmDelaySec   longest time an honest party's Ethereum transaction waits (>= 1 tick)
 *     evmCensSec    extra censorship budget on Ethereum
 *     downSec       total downtime of the honest party (each honest party in L1)
 *     outageSec     total time during which every honest IceRoot relay of the honest party fails
 *     staleBlocks   how far behind the true tip an honest relay's status may be (accepted if
 *                   younger than maxStaleSeconds = 120 s, i.e. 15 blocks)
 *     relays        { k, adv, advFirst }: the honest party's IceRoot relays, how many the
 *                   adversary runs, and whether one of them is listed before every honest one
 *     crashPersist  the honest buyer's page may close between sending its claim and saving it
 *     takeDrop      the board may drop the TAKE message
 */
export function makeConfig(o = {}) {
  const prof = PROFILES[o.profile ?? "default"];
  const timing = { ...prof.timing, ...(o.timing ?? {}) };
  const Q = o.Q ?? prof.Q;
  const notes = [];
  const exact = (x, what) => {
    if (Math.abs(x - Math.round(x)) > 1e-9) notes.push(`${what}: ${x.toFixed(3)} rounded`);
  };
  const U = (blocks, mode, what) => {
    const x = (blocks * 24) / Q;
    if (what) exact(x, what);
    return mode === "ceil" ? Math.ceil(x - 1e-9) : mode === "floor" ? Math.floor(x + 1e-9) : Math.round(x);
  };
  const T = (sec, mode, what) => {
    const x = sec / Q;
    if (what) exact(x, what);
    return mode === "ceil" ? Math.ceil(x - 1e-9) : mode === "floor" ? Math.floor(x + 1e-9) : Math.round(x);
  };
  const bs = timing.blockSeconds;
  const relays = { k: 2, adv: 0, advFirst: true, ...(o.relays ?? {}) };
  const c = {
    flow: o.flow ?? "sell",
    adversary: o.adversary ?? "user",
    profile: o.profile ?? "default",
    Q, timing, notes,
    // Seconds per height unit at nominal speed (used to evaluate the code's "blocks x 8 s" sums).
    unitBlocks: Q / 24,
    // ---- protocol constants in model units
    iceLongU: U(timing.iceLongBlocks, "round", "iceLongBlocks"),
    iceShortU: U(timing.iceShortBlocks, "round", "iceShortBlocks"),
    finMarginU: U(timing.finalityMarginBlocks, "ceil", "finalityMarginBlocks"),
    minLockU: U(o.minLockBlocks ?? prof.minLockBlocks, "ceil", "minLockBlocks"),
    evmLongT: T(timing.evmLongSeconds, "round", "evmLongSeconds"),
    evmShortT: T(timing.evmShortSeconds, "round", "evmShortSeconds"),
    revealMarginT: T(timing.revealMarginSeconds, "ceil", "revealMarginSeconds"),
    // SELL check: (expiry - tip) * blockSeconds >= evmShort + safety
    sellNeedSec: timing.evmShortSeconds + timing.safetySeconds,
    // BUY check: left >= ceil(iceShort * bs * factor) + safety + stall
    buyNeedSec: Math.ceil(timing.iceShortBlocks * bs * (timing.blockRateFactor ?? 1)) + timing.safetySeconds + (timing.stallSeconds ?? 0),
    escrowMinT: T(30 * 60, "ceil"),
    userMinConf: o.userMinConf ?? prof.userMinConf,
    resolverMinConf: o.resolverMinConf ?? prof.resolverMinConf,
    // ---- environment
    slow: o.slow ?? true,
    stallT: T(o.stallSec ?? 0, "floor"),
    finStallT: T(o.finStallSec ?? 0, "floor"),
    lagMinU: U(o.lagMinBlocks ?? 70, "floor"),
    lagMaxU: U(o.lagMaxBlocks ?? 90, "ceil"),
    iceDelayT: Math.max(1, T(o.iceDelaySec ?? Q, "ceil")),
    iceCensT: T(o.iceCensSec ?? 0, "floor"),
    evmDelayT: Math.max(1, T(o.evmDelaySec ?? Q, "ceil")),
    evmCensT: T(o.evmCensSec ?? 0, "floor"),
    downT: T(o.downSec ?? 0, "floor"),
    outageT: T(o.outageSec ?? 0, "floor"),
    staleU: U(o.staleBlocks ?? 0, "ceil"),
    relays,
    crashPersist: !!o.crashPersist,
    finStallAnywhere: !!o.finStallAnywhere,
    // r6 behaviour (default); version "r5" or "r4" gives the earlier code
    r5: ["r5", "r6"].includes(o.version ?? "r6"),
    r6: (o.version ?? "r6") === "r6",
    reorgDepth: o.reorgDepth ?? 0, // Ethereum reorganization depth, blocks
    reorgs: o.reorgs ?? 0, // how many reorganizations
    slowSteps: o.slowSteps ?? 0, // funding steps slower than stepTimeoutMs (r5 tick)
    bakRestarts: o.bakRestarts ?? 0, // restarts from the .bak state copy right after a funding send
    // patched: the model follows audit4/model/patches/
    patched: !!o.patched,
    takeDrop: o.takeDrop ?? true,
    // Adversary grids: offsets it may choose for its own lock (units / ticks). Filled below.
    advGridStep: o.advGridStep ?? 1,
    maxStates: o.maxStates ?? 20_000_000,
    // The first lock is made at the quote; its inclusion delay decides the "made too late" checks.
    firstLockDelaySec: o.firstLockDelaySec ?? 30,
    quoteTtl: o.quoteTtl ?? prof.quoteTtl,
  };
  c.lagMinU = Math.min(c.lagMinU, c.lagMaxU);
  c.staleMarginU = U(Math.ceil(120 / bs), "ceil");
  // The resolver refuses a first lock made after the quote could be taken (bot.mjs handleSell /
  // handleBuy); the honest user locks at once, so this only matters through firstLockDelaySec.
  const lateSellBlocks = Math.ceil((c.quoteTtl + timing.orderLockWindowSeconds) / bs) + 15;
  const lateBuySec = c.quoteTtl + timing.orderLockWindowSeconds + 60;
  c.firstLockLate = c.flow === "sell" ? c.firstLockDelaySec / bs > lateSellBlocks : c.firstLockDelaySec > lateBuySec;
  // A horizon past every expiry, stall, finality stall, delay and resend period.
  const longestSec = c.flow === "sell"
    ? Math.max(timing.iceLongBlocks * 12, 7 * 3600) + (o.stallSec ?? 0) + (o.finStallSec ?? 0)
    : Math.max(timing.evmLongSeconds, timing.iceShortBlocks * 12 * 4) + (o.stallSec ?? 0) + (o.finStallSec ?? 0);
  c.horizonT = T(longestSec + (o.lagMaxBlocks ?? 90) * 12 + (o.iceDelaySec ?? Q) * 3 + (o.evmDelaySec ?? Q) * 3 + (o.iceCensSec ?? 0) + (o.evmCensSec ?? 0) + (o.downSec ?? 0) + (o.outageSec ?? 0) + 4 * 3600, "ceil") + 6;
  if (o.horizonT) c.horizonT = o.horizonT;
  return c;
}

/** One line describing a configuration's bounds, in the units of the code. */
export function describe(c) {
  const r = c.relays;
  return [
    `flow=${c.flow}`, `adv=${c.adversary}`, `profile=${c.profile}`, `Q=${c.Q}s`,
    `stall=${c.stallT * c.Q}s`, `finStall=${c.finStallT * c.Q}s`, `slow=${c.slow ? "8-12s" : "8s"}`,
    `lag=${(c.lagMinU * c.unitBlocks) | 0}-${(c.lagMaxU * c.unitBlocks) | 0}blk`,
    `iceDelay=${c.iceDelayT * c.Q}s(+cens ${c.iceCensT * c.Q}s)`, `evmDelay=${c.evmDelayT * c.Q}s(+cens ${c.evmCensT * c.Q}s)`,
    `down=${c.downT * c.Q}s`, `outage=${c.outageT * c.Q}s`, `stale=${c.staleU * c.unitBlocks}blk`,
    `relays=${r.k}(adv ${r.adv}${r.adv ? (r.advFirst ? ", listed first" : ", listed last") : ""})`,
    c.crashPersist ? "crashPersist" : "", c.patched ? "PATCHED" : "", c.r6 ? "r6" : c.r5 ? "r5" : "r4", c.reorgs ? `reorg ${c.reorgDepth} blk x${c.reorgs}` : "", c.slowSteps ? `slowSteps=${c.slowSteps}` : "", c.bakRestarts ? `bakRestarts=${c.bakRestarts}` : "", c.firstLockLate ? "firstLockLate" : "",
  ].filter(Boolean).join(" ");
}
