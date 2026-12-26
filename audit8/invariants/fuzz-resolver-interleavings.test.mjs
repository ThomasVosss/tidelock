// Random interleavings of adversarial users against the real resolver (the project's harness:
// in-process EVM, scriptable IceRoot node, real board relay). Seeded (FUZZ_SEED), FUZZ_RUNS runs of
// FUZZ_STEPS actions. After every tick, three invariants are checked:
//   A. no two resolver locks for one hash lock (S5);
//   B. every resolver lock answers a user lock that passes every term (S6: asset or token, amount,
//      hash lock, parties, expiry);
//   C. a reservation whose user lock can never pass is released within the quote window plus
//      lockSeenGraceSeconds plus one pass (E1/E4).
// On r10, C fails (finding 1); A and B held in every run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWith, mintUsdc, ticks, iceAddress, newSecret, ROOT, NATIVE, nowS, sleep } from "./lib/env.mjs";

const SEED = Number(process.env.FUZZ_SEED ?? 7);
const RUNS = Number(process.env.FUZZ_RUNS ?? 3);
const STEPS = Number(process.env.FUZZ_STEPS ?? 30);
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s + 0x6d2b79f5) >>> 0), (((s ^ (s >>> 15)) * (s | 1)) >>> 0) / 2 ** 32);
}

test("resolver invariants under random adversarial interleavings", async () => {
  const violations = { A: [], B: [], C: [] };
  for (let run = 0; run < RUNS; run++) {
    const R = rng(SEED + run);
    const int = (a, b) => a + Math.floor(R() * (b - a + 1));
    const pick = (xs) => xs[int(0, xs.length - 1)];
    const env = await setupWith();
    const usdc = env.evm.usdc.address;
    const swaps = []; // { r, quote, kind, lockId, bad }
    try {
      for (let step = 0; step < STEPS; step++) {
        const act = pick(["request", "request", "take", "take", "time", "mine", "tick"]);
        if (act === "request") {
          const side = pick(["sell", "buy"]);
          const token = pick([NATIVE, usdc]);
          const rootAmount = pick([10n, 11n, 500n, 2_000n, 50_000n, 50_001n]) * ROOT + pick([0n, 0n, 1n]);
          const evmIdx = int(2, 9);
          const userEvm = env.evm.accounts[evmIdx];
          const userIce = await iceAddress(int(1, 2 ** 30).toString(16).padStart(64, "e"));
          env.ice.setBalance(userIce, 100_000n * ROOT);
          if (token !== NATIVE) await mintUsdc(env, userEvm, 100_000n * 10n ** 6n);
          const s = newSecret();
          const r = await env.request({ side, rootAmount, userIce, userEvm, token, hashLock: s.hashLock });
          const quote = await env.waitQuote(r.request.id, 2500);
          if (quote) swaps.push({ ...r, ...s, quote, side, token, rootAmount, userIce, userEvm, evmIdx });
        } else if (act === "take") {
          const x = swaps.filter((w) => !w.kind).at(-1 - int(0, 1));
          if (!x) continue;
          x.kind = pick(["phantom", "good", "short", "amount", "asset-or-token", "late"]);
          const tokenAmount = BigInt(x.quote.tokenAmount);
          if (x.kind === "late") await env.advance(x.quote.validUntil - nowS() + 130);
          if (x.side === "sell") {
            const h = env.ice.state.height;
            const opts = { sender: x.userIce, recipient: env.resolverIce, amount: x.rootAmount, hashLock: x.hashLock, expiryHeight: h + 3600, createdHeight: h - 5 };
            if (x.kind === "short") opts.expiryHeight = h + 900;
            if (x.kind === "amount") opts.amount = x.rootAmount - 1n;
            if (x.kind === "asset-or-token") opts.assetId = "ab".repeat(32);
            x.lockId = x.kind === "phantom" ? "cd".repeat(16) + int(0, 2 ** 30).toString(16).padStart(32, "0") : env.ice.addLock(opts);
          } else {
            const now = await env.evm.now();
            let token = x.token, amount = tokenAmount, expiry = now + 12 * 3600;
            if (x.kind === "short") expiry = now + 3600;
            if (x.kind === "amount") amount = tokenAmount - 1n;
            if (x.kind === "asset-or-token") token = x.token === NATIVE ? usdc : NATIVE;
            if (x.kind === "phantom") x.lockId = "ef".repeat(16) + int(0, 2 ** 30).toString(16).padStart(32, "0");
            else {
              if (token !== NATIVE) {
                await mintUsdc(env, x.userEvm, amount);
                await env.evm.usdc.as(x.evmIdx).write("approve", [env.evm.escrow.address, amount]);
              }
              x.lockId = (await env.evm.userLock(x.evmIdx, { token, recipient: env.resolverEvm, amount, hashLock: x.hashLock, expiry })).slice(2);
            }
          }
          x.bad = x.kind !== "good";
          x.takenAt = nowS();
          await env.take(x.boardSecret, x.request, x.quote, x.lockId);
        } else if (act === "time") {
          await env.advance(pick([30, 120, 300, 600, 900]));
        } else if (act === "mine") {
          env.ice.mine(pick([1, 10, 100]));
          await env.evm.mine(pick([1, 12]));
        }
        await ticks(env, 1, 120);
        // ---- invariants
        const ours = await env.evm.locks({ sender: env.resolverEvm });
        const byHash = new Map();
        for (const l of ours) byHash.set(l.hashLock, (byHash.get(l.hashLock) ?? 0) + 1);
        const iceOurs = [...env.ice.state.locks.values()].filter((l) => l.sender === env.resolverIce);
        for (const l of iceOurs) byHash.set(`0x${l.hash_lock}`, (byHash.get(`0x${l.hash_lock}`) ?? 0) + 1);
        for (const [h, n] of byHash) if (n > 1) violations.A.push(`run ${run} step ${step}: ${n} resolver locks for ${h.slice(0, 12)}`);
        for (const x of swaps) {
          const funded = ours.some((l) => l.hashLock === `0x${x.hashLock}`) || iceOurs.some((l) => l.hash_lock === x.hashLock);
          if (funded && x.bad) violations.B.push(`run ${run} step ${step}: funded a ${x.side} '${x.kind}' lock`);
          const e = env.resolver.state[x.request.id];
          const deadline = x.quote.validUntil + 120 + 600 + 30;
          if (x.bad && e && !e.done && !e.released && !e.myLock && nowS() > deadline) {
            const msg = `run ${run}: ${x.side} '${x.kind}' still reserved ${nowS() - deadline}s past its deadline`;
            if (!violations.C.includes(msg.replace(/\d+s past/, "")) ) violations.C.push(msg);
          }
        }
      }
      // A final day, so every bad reservation is due.
      await env.advance(24 * 3600);
      env.ice.mine(10_800);
      await ticks(env, 3, 150);
      for (const x of swaps) {
        const e = env.resolver.state[x.request.id];
        if (x.bad && e && !e.done && !e.released && !e.myLock) violations.C.push(`run ${run}: ${x.side} '${x.kind}' (${x.token === NATIVE ? "ETH" : "USDC"}) still reserved one day later`);
      }
    } finally {
      await env.close();
    }
    await sleep(100);
  }
  const uniq = (xs) => [...new Set(xs.map((m) => m.replace(/ \d+s past its deadline/, " past its deadline")))];
  console.log(`A: ${uniq(violations.A).length} | B: ${uniq(violations.B).length} | C: ${uniq(violations.C).join("; ") || "none"}`);
  assert.deepEqual(violations.A, [], "A: no double lock");
  assert.deepEqual(violations.B, [], "B: nothing funded against a bad lock");
  // C is the finding: on r10 it records reservations that never end.
  assert.ok(violations.C.length > 0, "C violated on r10 (finding 1); after patch 01 this list is empty");
});
