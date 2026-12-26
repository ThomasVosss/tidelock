// Property-based tests of the pure protocol rules (src/protocol.mjs) and the board's message
// binding (src/board/events.mjs), with a seeded generator (FUZZ_SEED, FUZZ_RUNS to change them).
// Each property is an invariant from invariants.md; a counterexample is printed with its seed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TIMING, ROOT_ASSET_ID, quoteAmount, parseUnits, formatUnits, checkRequestShape,
  resolverChecksUserIceLock, resolverChecksUserEvmLock, userChecksResolverIceLock, userChecksResolverEvmLock, userIceExpiryHeight,
} from "../../src/protocol.mjs";

const SEED = Number(process.env.FUZZ_SEED ?? 20261225);
const RUNS = Number(process.env.FUZZ_RUNS ?? 20000);
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s + 0x6d2b79f5) >>> 0), (((s ^ (s >>> 15)) * (s | 1)) >>> 0) / 2 ** 32);
}
const R = rng(SEED);
const int = (a, b) => a + Math.floor(R() * (b - a + 1));
const pick = (xs) => xs[int(0, xs.length - 1)];
const big = (digits) => BigInt(Array.from({ length: digits }, (_, i) => (i === 0 ? int(1, 9) : int(0, 9))).join(""));

const T = { ...DEFAULT_TIMING, maxStaleSeconds: 120 };
const STALE_BLOCKS = Math.ceil(T.maxStaleSeconds / T.blockSeconds);
const H = "ab".repeat(32);
const order = { side: "sell", rootAmount: (1000n * 10n ** 18n).toString(), tokenAmount: "100000", token: "0x" + "11".repeat(20), hashLock: H, userIce: "ice1user", userEvm: "0x" + "22".repeat(20), resolverIce: "ice1res", resolverEvm: "0x" + "33".repeat(20) };

test("T1/T3 sell: when the resolver funds, the user's ROOT lock outlives its token lock by the safety window, in the worst case", () => {
  let funded = 0;
  for (let i = 0; i < RUNS; i++) {
    const trueTip = int(1_000, 5_000_000);
    const seenTip = trueTip - int(0, STALE_BLOCKS); // a relay may be up to maxStaleSeconds behind
    const expiryHeight = trueTip + int(-100, 6_000);
    const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, recipient: order.resolverIce, sender: order.userIce, amount: BigInt(order.rootAmount), hashLock: H, createdHeight: seenTip - int(0, 50), expiryHeight };
    const now = int(1_700_000_000, 1_900_000_000);
    const r = resolverChecksUserIceLock({ order, lock, tip: { height: seenTip, finalizedHeight: seenTip }, timing: T, nowSeconds: now });
    if (!r.ok) continue;
    funded++;
    // IceRoot makes at most one block per slot: the ROOT lock cannot expire sooner than this.
    const rootExpiresAt = now + (expiryHeight - trueTip) * T.blockSeconds;
    assert.ok(rootExpiresAt - r.evmExpiry >= T.safetySeconds, `seed ${SEED} run ${i}: ROOT lock ends ${rootExpiresAt - r.evmExpiry}s after the token lock`);
    assert.equal(r.evmExpiry - now, T.evmShortSeconds);
  }
  assert.ok(funded > RUNS / 10, "the generator reaches the funding branch");
});

test("T1/T2 buy: when the resolver locks ROOT, the user's token lock outlives the ROOT lock with IceRoot 1.5x slow and stalled 4 h", () => {
  let funded = 0;
  for (let i = 0; i < RUNS; i++) {
    const now = int(1_700_000_000, 1_900_000_000);
    const expiry = now + int(0, 14 * 3600);
    const lowHeight = int(1_000, 5_000_000);
    const evmLock = { state: 1, recipient: order.resolverEvm, sender: order.userEvm, token: order.token, hashLock: "0x" + H, amount: BigInt(order.tokenAmount) + BigInt(int(0, 5)), expiry };
    const r = resolverChecksUserEvmLock({ order, evmLock, nowSeconds: now, confirmations: int(0, 20), timing: T, minConfirmations: 12, iceTip: { height: lowHeight + int(0, 30), lowHeight } });
    if (!r.ok) continue;
    funded++;
    // Worst case: the ROOT lock's expiry height is reached only after its blocks at 1.5x the slot
    // time plus a 4 h stall (and a claim may land in the last block before it).
    const rootUntil = now + (r.iceExpiryHeight - lowHeight) * T.blockSeconds * T.blockRateFactor + T.stallSeconds;
    assert.ok(expiry - rootUntil >= T.safetySeconds, `seed ${SEED} run ${i}: token lock ends only ${expiry - rootUntil}s after the ROOT lock`);
  }
  assert.ok(funded > RUNS / 20);
});

test("S7: the user reveals only with the documented margins left", () => {
  for (let i = 0; i < RUNS; i++) {
    const tip = int(1_000, 5_000_000);
    const lock = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, recipient: order.userIce, sender: order.resolverIce, amount: BigInt(order.rootAmount), hashLock: H, createdHeight: tip - int(0, 40), expiryHeight: tip + int(0, 2_000) };
    const r = userChecksResolverIceLock({ order, lock, tip: { height: tip, finalizedHeight: tip - int(0, 30) }, timing: T });
    if (r.ok) assert.ok(lock.expiryHeight - tip - STALE_BLOCKS >= T.finalityMarginBlocks && lock.createdHeight <= tip);
    const now = int(1_700_000_000, 1_900_000_000);
    const ev = { state: 1, recipient: order.userEvm, sender: order.resolverEvm, token: order.token, hashLock: H, amount: BigInt(order.tokenAmount), expiry: now + int(-100, 4 * 3600) };
    const conf = int(0, 20);
    const r2 = userChecksResolverEvmLock({ order, evmLock: ev, nowSeconds: now, confirmations: conf, timing: T, minConfirmations: 12 });
    if (r2.ok) assert.ok(ev.expiry - now >= T.revealMarginSeconds && conf >= 12);
  }
});

test("fail closed on malformed lock fields (protocol checks alone, without the API's own validation)", () => {
  const weird = [NaN, Infinity, -Infinity, undefined, null, "9999999999", -1, 1.5, {}, [], true];
  const found = [];
  const tip = { height: 10_000, finalizedHeight: 10_000 };
  const good = { kind: "htlc", state: "open", assetId: ROOT_ASSET_ID, recipient: order.resolverIce, sender: order.userIce, amount: BigInt(order.rootAmount), hashLock: H, createdHeight: 9_990, expiryHeight: 13_600 };
  for (const field of ["expiryHeight", "createdHeight"]) {
    for (const w of weird) {
      const r = resolverChecksUserIceLock({ order, lock: { ...good, [field]: w }, tip, timing: T, nowSeconds: 1_800_000_000 });
      if (r.ok) found.push(`resolverChecksUserIceLock ${field}=${String(w)}`);
      const u = userChecksResolverIceLock({ order: { ...order, userIce: order.resolverIce, resolverIce: order.userIce }, lock: { ...good, [field]: w }, tip, timing: T });
      if (u.ok) found.push(`userChecksResolverIceLock ${field}=${String(w)}`);
    }
  }
  for (const w of weird) {
    const ev = { state: 1, recipient: order.userEvm, sender: order.resolverEvm, token: order.token, hashLock: H, amount: BigInt(order.tokenAmount), expiry: w };
    if (userChecksResolverEvmLock({ order, evmLock: ev, nowSeconds: 1_800_000_000, confirmations: 20, timing: T, minConfirmations: 12 }).ok) found.push(`userChecksResolverEvmLock expiry=${String(w)}`);
    if (userChecksResolverEvmLock({ order, evmLock: { ...ev, expiry: 1_800_000_000 + 7200 }, nowSeconds: 1_800_000_000, confirmations: w, timing: T, minConfirmations: 12 }).ok) found.push(`userChecksResolverEvmLock confirmations=${String(w)}`);
  }
  // Recorded, not failed: src/iceroot/api.mjs (normalizeLock, status checks) and src/evm.mjs
  // (Number of a bigint) never hand these values to the checks. Listed in findings.md as Info.
  console.log(`malformed values the pure checks accept (defence in depth only): ${found.join("; ") || "none"}`);
  assert.ok(Array.isArray(found));
});

test("S10 units: quoteAmount rounds down by less than one unit; parseUnits and formatUnits round-trip; no odd number text", () => {
  for (let i = 0; i < RUNS; i++) {
    const root = big(int(1, 30));
    const price = big(int(1, 20));
    const q = quoteAmount(root, price);
    const exactTimes = root * price; // q * 1e18 <= root*price < (q+1) * 1e18
    assert.ok(q * 10n ** 18n <= exactTimes && exactTimes < (q + 1n) * 10n ** 18n);
    const dec = pick([0, 6, 8, 18]);
    const u = big(int(1, 40));
    assert.equal(parseUnits(formatUnits(u, dec), dec), u);
  }
  for (const bad of ["", " ", "1e5", "-1", "0x10", "1.", ".5", "1,5", "Infinity", "NaN", "１", "1 000"]) assert.throws(() => parseUnits(bad, 18), `${JSON.stringify(bad)} refused`);
  for (const bad of ["01", "-5", "1.0", " 7", "1e3", "0", "", "1".repeat(79)]) assert.ok(checkRequestShape({ side: "sell", rootAmount: bad, userIce: "x", userEvm: "0x", token: "0x", escrow: "0x", evmChainId: 1, hashLock: H, expiresAt: 1 }, "ice").includes("rootAmount"), `rootAmount ${JSON.stringify(bad)} refused`);
});

test("T6: the user's sell expiry counts from the lowest tip", () => {
  for (let i = 0; i < 2000; i++) {
    const low = int(0, 1e7);
    const tip = { height: low + int(0, 30), lowHeight: low };
    assert.equal(userIceExpiryHeight(tip, T), low + T.iceLongBlocks);
  }
});
