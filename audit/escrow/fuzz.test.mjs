// Stateful property-based fuzz test of SwapEscrow.
//
//   node --test audit/escrow/fuzz.test.mjs
//   FUZZ_SEED=1234 FUZZ_SEQS=3000 FUZZ_STEPS=30 node --test audit/escrow/fuzz.test.mjs
//
// Each sequence starts from the same deployed state (EVM snapshot) and runs random lock / claim /
// refund / withdrawNativeCredit / time-warp / oracle / blocklist / re-entry-arming steps from EOAs
// and adversarial contracts, over native ETH and several token kinds (standard 18 and 6 decimals,
// no-return, transfer-hook (re-entrant), blocklist, fee-on-transfer, and an unlisted token).
//
// A reference model predicts, for every step, whether it must succeed and every resulting balance,
// credit and lock field. After every step one view call (Probe.snapshot) reads the chain and checks:
//   - every balance of every tracked account for every token equals the model (exact payouts);
//   - conservation: per token, the sum over all tracked accounts never changes;
//   - escrow balance per token >= sum of open lock amounts (+ outstanding nativeCredit for ETH);
//   - a lock is paid out at most once (state only Open -> Claimed | Refunded; one Claimed/Refunded event);
//   - only the recipient (right secret, before expiry) or the sender (at/after expiry) receives a
//     lock's funds (the model pays nobody else, and balances must match it exactly);
//   - getLock / secretOf / events (Locked, Claimed, Refunded, NativeCredited) agree with the model;
//   - no re-entry attempt from the attacker contract ever succeeds.
// Every step checks the token it touched and the lock it touched; every 10th step and the end of
// every sequence check all tokens, all accounts, all locks and the attacker's success counter.
// Transactions run with gas price 0 and test-chosen block timestamps, so the run is deterministic
// for a given seed; the seed is printed and a failure reports seed, sequence and step log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { auditEvm, art, NATIVE, ZERO, ZERO32, revertName } from "./lib.mjs";

const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));
const SEQS = Number(process.env.FUZZ_SEQS ?? 2000);
const STEPS = Number(process.env.FUZZ_STEPS ?? 20);
const MIN = 30 * 60, MAX = 7 * 24 * 3600;

// ---------------------------------------------------------------- seeded PRNG (mulberry32)
function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  const pick = (xs) => xs[int(xs.length)];
  const chance = (p) => next() < p;
  const big = (maxIncl) => {
    let v = 0n;
    for (let i = 0; i < 4; i++) v = (v << 32n) | BigInt(int(2 ** 32));
    return v % (maxIncl + 1n);
  };
  const bytes32 = () => `0x${Array.from({ length: 32 }, () => int(256).toString(16).padStart(2, "0")).join("")}`;
  const weighted = (table) => {
    const total = table.reduce((s, [w]) => s + w, 0);
    let r = next() * total;
    for (const [w, v] of table) if ((r -= w) < 0) return v;
    return table.at(-1)[1];
  };
  return { next, int, pick, chance, big, bytes32, weighted };
}

const sha = (h) => `0x${createHash("sha256").update(Buffer.from(h.slice(2), "hex")).digest("hex")}`;
const lc = (a) => a.toLowerCase();

test(`escrow invariants hold over random sequences (seed ${SEED})`, { timeout: 3_600_000 }, async () => {
  console.log(`fuzz seed ${SEED}, ${SEQS} sequences x ${STEPS} steps (reproduce: FUZZ_SEED=${SEED})`);
  const evm = await auditEvm();
  const A = evm.accounts;
  const DEPLOYER = A[0];

  // ------------------------------------------------------------ deployment
  const std = await evm.deploy("MockToken", ["Std", "STD", 18]);
  const usdc = await evm.deploy("MockToken", ["USD", "USD", 6]);
  const noret = await evm.deploy("NoReturnToken");
  const hook = await evm.deploy("HookToken");
  const blk = await evm.deploy("BlocklistToken");
  const fee = await evm.deploy("FeeOnTransferToken");
  const unlisted = await evm.deploy("MockToken", ["Un", "UN", 18]);
  const oracle = await evm.deploy("MockSanctions");
  const caps = { [NATIVE]: 5n * 10n ** 18n, [std.address]: 10n ** 24n, [usdc.address]: 10n ** 10n, [noret.address]: 10n ** 12n, [hook.address]: 10n ** 24n, [blk.address]: 10n ** 12n, [fee.address]: 10n ** 24n };
  const listed = Object.keys(caps);
  const escrow = await evm.deploy("SwapEscrow", [oracle.address, listed, listed.map((t) => caps[t])]);
  const attacker = await evm.deploy("Reenterer");
  const rejecter = await evm.deploy("EthRejecter");
  const burner = await evm.deploy("EthRejecter");
  await burner.send(DEPLOYER, "setBurn", [true]);
  const heavy = await evm.deploy("HeavyReceiver");
  const probe = await evm.deploy("Probe");
  await attacker.send(DEPLOYER, "arm", [escrow.address, ZERO32, ZERO32, ZERO]);
  await hook.send(DEPLOYER, "setHook", [attacker.address]);

  const EOAS = [A[1], A[2], A[3], A[4], A[5]];
  const UNFUNDED = A[6]; // has ETH, no tokens, no approvals
  const tokenObjs = [std, usdc, noret, hook, blk, fee, unlisted];
  for (const who of EOAS) {
    for (const t of tokenObjs) {
      await t.send(DEPLOYER, "mint", [who, 10n ** 30n]);
      await t.send(who, "approve", [escrow.address, 2n ** 256n - 1n]);
    }
  }
  const TOKENS = [NATIVE, std.address, usdc.address, noret.address, hook.address, blk.address, fee.address, unlisted.address];
  const kind = {
    [NATIVE]: "native", [std.address]: "std", [usdc.address]: "std", [noret.address]: "std", [hook.address]: "hook",
    [blk.address]: "blk", [fee.address]: "fee", [unlisted.address]: "unlisted",
  };
  const ACCOUNTS = [DEPLOYER, ...EOAS, UNFUNDED, attacker.address, rejecter.address, burner.address, heavy.address, NATIVE, escrow.address, std.address];
  const idx = Object.fromEntries(ACCOUNTS.map((a, i) => [lc(a), i]));
  const receives = (to) => { // how a native payment with 50k gas to `to` ends: "paid" or "credit"
    const a = lc(to);
    if (a === lc(rejecter.address) || a === lc(burner.address) || a === lc(heavy.address)) return "credit";
    if (TOKENS.some((t) => t !== NATIVE && lc(t) === a)) return "credit"; // token contracts have no receive()
    return "paid";
  };
  const acceptsFullGas = (to) => { // withdrawNativeCredit(to) sends with all gas
    const a = lc(to);
    return !(a === lc(rejecter.address) || a === lc(burner.address) || TOKENS.some((t) => t !== NATIVE && lc(t) === a));
  };
  const RECIPIENTS = [...EOAS, UNFUNDED, attacker.address, rejecter.address, burner.address, heavy.address, NATIVE, ZERO, escrow.address, std.address];
  const escrowAbi = escrow.abi;
  const probeAbi = art("Probe").abi;

  const prof = { probe: 0, reset: 0 };
  async function readChain(ids, toks) {
    const t0 = performance.now();
    try { return await readChain0(ids, toks); } finally { prof.probe += performance.now() - t0; }
  }
  async function readChain0(ids, toks = TOKENS) {
    const data = await evm.rpc("eth_call", [{ to: probe.address, data: encodeFunctionData({ abi: probeAbi, functionName: "snapshot", args: [escrow.address, toks, ACCOUNTS, ids] }) }, "latest"]);
    const [bals, credits, locks, secrets] = decodeFunctionResult({ abi: probeAbi, functionName: "snapshot", data });
    const b = {};
    toks.forEach((t, ti) => { b[t] = ACCOUNTS.map((_, k) => bals[ti * ACCOUNTS.length + k]); });
    return { bal: b, credits: [...credits], locks, secrets };
  }

  const base = await readChain([]);
  const totals = Object.fromEntries(TOKENS.map((t) => [t, base.bal[t].reduce((s, x) => s + x, 0n)]));
  const snap0Clock = evm.now();
  let snap = await evm.snapshot();
  const rnd = prng(SEED);
  let steps = 0;
  const counts = {};
  const stats = {};
  const stat = (k) => { stats[k] = (stats[k] ?? 0) + 1; };
  let reentryAttempts = 0n;

  for (let seq = 0; seq < SEQS; seq++) {
    const tr = performance.now();
    await evm.revert(snap);
    snap = await evm.snapshot();
    prof.reset += performance.now() - tr;
    evm.setClock(snap0Clock);

    // ---------------------------------------------------------- model
    const bal = Object.fromEntries(TOKENS.map((t) => [t, [...base.bal[t]]]));
    const credit = [...base.credits];
    const locks = []; // { id, sender, recipient, token, amount, hashLock, expiry, state, secret, payouts }
    const nonce = {};
    const sanctioned = new Set();
    const blocked = new Set();
    let armed = null;
    const log = [];
    const eventCount = {};

    const move = (t, from, to, v) => { bal[t][idx[lc(from)]] -= v; bal[t][idx[lc(to)]] += v; };
    const fail = (msg) => {
      throw new Error(`${msg}\n  seed ${SEED}, sequence ${seq}, step ${log.length}\n  steps:\n    ${log.join("\n    ")}`);
    };

    // Predicts the outcome of paying a lock: returns false if the payment reverts.
    function pay(l, to) {
      if (l.token === NATIVE) {
        if (receives(to) === "paid") move(NATIVE, escrow.address, to, l.amount);
        else credit[idx[lc(to)]] += l.amount; // the coin stays in the escrow, booked to `to`
        return true;
      }
      if (kind[l.token] === "blk" && blocked.has(lc(to))) return false;
      move(l.token, escrow.address, to, l.amount);
      return true;
    }

    // Applies a model transition atomically: on predicted failure, nothing changes.
    function transaction(fn) {
      const saved = { bal: Object.fromEntries(TOKENS.map((t) => [t, [...bal[t]]])), credit: [...credit] };
      const ok = fn();
      if (!ok) {
        for (const t of TOKENS) bal[t] = saved.bal[t];
        credit.splice(0, credit.length, ...saved.credit);
      }
      return ok;
    }

    function checkEvents(r, expect) {
      const evs = r.ok ? escrow.events(r.receipt) : [];
      for (const e of evs) {
        if (e.eventName === "Claimed" || e.eventName === "Refunded") {
          const k = e.args.lockId;
          eventCount[k] = (eventCount[k] ?? 0) + 1;
          if (eventCount[k] > 1) fail(`second payout event for lock ${k}`);
        }
      }
      const names = evs.map((e) => e.eventName).join(",");
      if (expect !== undefined && names !== expect) fail(`events ${names} != expected ${expect}`);
      return evs;
    }

    // Every step checks the token and the lock the step touched; every 10th step and the end of the
    // sequence check every token, account and lock (a full probe costs ~1 ms per token).
    let touched = NATIVE, touchedLock = null, stepNo = 0, lastFull = false;
    async function compare(stepName, predictedOk, r) {
      if (predictedOk !== r.ok) fail(`${stepName}: model predicted ${predictedOk ? "success" : "revert"}, chain ${r.ok ? "succeeded" : `reverted (${revertName(r.error)})`}`);
      const full = stepNo % 10 === 9 || stepNo === STEPS;
      lastFull = full;
      const toks = full ? TOKENS : [touched];
      const checked = full ? locks : locks.filter((l) => l.id === touchedLock);
      const ch = await readChain(checked.map((l) => l.id), toks);
      if (full && (await attacker.read("successes")) !== 0n) fail("a re-entrant call into the escrow succeeded");
      for (const t of toks) {
        let sum = 0n;
        for (let i = 0; i < ACCOUNTS.length; i++) {
          sum += ch.bal[t][i];
          if (ch.bal[t][i] !== bal[t][i]) fail(`balance mismatch token ${t} account ${ACCOUNTS[i]}: chain ${ch.bal[t][i]} model ${bal[t][i]}`);
        }
        if (sum !== totals[t]) fail(`conservation broken for ${t}: ${sum} != ${totals[t]}`);
        const open = locks.filter((l) => l.state === 1 && l.token === t).reduce((s, l) => s + l.amount, 0n);
        const owed = open + (t === NATIVE ? ch.credits.reduce((s, x) => s + x, 0n) : 0n);
        if (ch.bal[t][idx[lc(escrow.address)]] < owed) fail(`escrow insolvent for ${t}: holds ${ch.bal[t][idx[lc(escrow.address)]]}, owes ${owed}`);
      }
      for (let i = 0; i < ACCOUNTS.length; i++) if (ch.credits[i] !== credit[i]) fail(`credit mismatch ${ACCOUNTS[i]}: chain ${ch.credits[i]} model ${credit[i]}`);
      checked.forEach((l, i) => {
        const c = ch.locks[i];
        if (lc(c.sender) !== lc(l.sender) || lc(c.recipient) !== lc(l.recipient) || lc(c.token) !== lc(l.token) || c.amount !== l.amount || c.hashLock !== l.hashLock || Number(c.expiry) !== l.expiry || Number(c.state) !== l.state) {
          fail(`lock ${l.id} differs from model: ${JSON.stringify(c, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
        }
        if (l.payouts > 1) fail(`lock ${l.id} paid ${l.payouts} times`);
        const want = l.state === 2 ? l.revealed : ZERO32;
        if (ch.secrets[i] !== want) fail(`secretOf(${l.id}) = ${ch.secrets[i]}, expected ${want}`);
        if (l.state === 2 && sha(ch.secrets[i]) !== l.hashLock) fail(`secretOf does not open the hash lock of ${l.id}`);
      });
      steps++;
    }

    for (let step = 0; step < STEPS; step++) {
      stepNo = step;
      touched = NATIVE;
      touchedLock = null;
      lastFull = false;
      const now = evm.now(); // timestamp of the next transaction
      const action = rnd.weighted([[34, "lock"], [24, "claim"], [16, "refund"], [6, "withdraw"], [10, "warp"], [3, "sanction"], [3, "block"], [3, "arm"], [1, "sendEth"]]);
      counts[action] = (counts[action] ?? 0) + 1;

      if (action === "lock") {
        const viaContract = rnd.chance(0.12);
        const token = viaContract ? NATIVE : rnd.weighted([[30, NATIVE], [15, std.address], [12, usdc.address], [10, noret.address], [10, hook.address], [10, blk.address], [4, fee.address], [3, unlisted.address]]);
        const sender = viaContract ? rnd.pick([attacker.address, rejecter.address]) : rnd.chance(0.05) ? UNFUNDED : rnd.pick(EOAS);
        const recipient = rnd.weighted([[70, rnd.pick(EOAS)], [6, attacker.address], [5, rejecter.address], [3, burner.address], [5, heavy.address], [2, UNFUNDED], [2, NATIVE], [2, ZERO], [2, escrow.address], [3, rnd.pick(RECIPIENTS)]]);
        const cap = caps[token] ?? 10n ** 18n;
        const amount = rnd.weighted([[5, 0n], [10, 1n], [55, 1n + rnd.big(cap - 1n)], [15, cap], [5, cap + 1n], [10, rnd.big(cap / 1000n)]]);
        let secret = null, hashLock;
        const reuse = locks.filter((l) => l.secret);
        const hsel = rnd.weighted([[72, "fresh"], [14, "reuse"], [9, "unknown"], [5, "zero"]]);
        if (hsel === "reuse" && reuse.length) { const l = rnd.pick(reuse); secret = l.secret; hashLock = l.hashLock; }
        else if (hsel === "unknown") hashLock = rnd.bytes32();
        else if (hsel === "zero") hashLock = ZERO32;
        else { secret = rnd.bytes32(); hashLock = sha(secret); }
        const expiry = now + rnd.weighted([[4, MIN - 1], [8, MIN], [70, MIN + rnd.int(MAX - MIN)], [8, MAX], [4, MAX + 1], [6, MIN + rnd.int(4 * 3600)]]);
        let value = 0n;
        if (token === NATIVE) value = viaContract ? amount : rnd.weighted([[85, amount], [5, amount + 1n], [5, amount > 0n ? amount - 1n : 0n], [5, 0n]]);
        else if (rnd.chance(0.06)) value = 1n;
        const payer = viaContract ? DEPLOYER : sender;
        touched = token;

        const predicted = transaction(() => {
          if (!caps[token]) return false;
          if (lc(recipient) === lc(ZERO) || lc(recipient) === lc(escrow.address)) return false;
          // After the review: the native marker and any accepted token are refused as recipients.
          if (lc(recipient) === lc(NATIVE) || Object.keys(caps).some((t) => caps[t] && lc(t) === lc(recipient))) return false;
          if (amount === 0n || amount > caps[token]) return false;
          if (hashLock === ZERO32) return false;
          if (expiry < now + MIN || expiry > now + MAX) return false;
          if (sanctioned.has(lc(sender)) || sanctioned.has(lc(recipient))) return false;
          if (token === NATIVE) {
            if (value !== amount) return false;
            move(NATIVE, payer, escrow.address, value);
            return true;
          }
          if (value !== 0n) return false;
          if (kind[token] === "fee" && amount / 100n !== 0n) return false; // delivers less: refused (below 100 units the 1 % rounds to 0)
          if (lc(sender) === lc(UNFUNDED)) return false; // no allowance / balance
          if (kind[token] === "blk" && blocked.has(lc(escrow.address))) return false;
          move(token, sender, escrow.address, amount);
          return true;
        });

        let r;
        if (!viaContract) r = await escrow.send(sender, "lock", [token, recipient, amount, hashLock, BigInt(expiry)], value);
        else if (lc(sender) === lc(attacker.address)) r = await attacker.send(DEPLOYER, "lockNative", [hashLock, recipient, BigInt(expiry)], value);
        else r = await rejecter.send(DEPLOYER, "lockNative", [escrow.address, recipient, hashLock, BigInt(expiry)], value);
        if (r.ok) stat(`lock ok ${kind[token]}${viaContract ? " via contract" : ""}`);
        log.push(`t=${now} lock ${kind[token]} from ${sender} to ${recipient} amount ${amount} value ${value} hash ${hsel} expiry +${expiry - now} => ${r.ok ? "ok" : revertName(r.error)}`);

        if (predicted) {
          const n = nonce[lc(sender)] ?? 0;
          const id = keccak256(encodeAbiParameters(
            [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint64" }],
            [31337n, escrow.address, sender, BigInt(n), recipient, token, amount, hashLock, BigInt(expiry)],
          ));
          nonce[lc(sender)] = n + 1;
          if (locks.some((l) => l.id === id)) fail(`lock id collision ${id}`);
          touchedLock = id;
          locks.push({ id, sender, recipient, token, amount, hashLock, expiry, state: 1, secret, payouts: 0, reusedHash: hsel === "reuse" && secret !== null });
          if (r.ok) {
            const ev = checkEvents(r, "Locked")[0];
            const a = ev.args;
            if (a.lockId !== id || lc(a.sender) !== lc(sender) || lc(a.recipient) !== lc(recipient) || lc(a.token) !== lc(token) || a.amount !== amount || a.hashLock !== hashLock || Number(a.expiry) !== expiry) fail(`Locked event differs from the lock: ${JSON.stringify(a, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
          }
        } else checkEvents(r);
        await compare("lock", predicted, r);
      } else if (action === "claim" || action === "refund") {
        const pickFrom = locks.filter((l) => l.state === 1);
        const l = rnd.chance(0.85) && pickFrom.length ? rnd.pick(pickFrom) : locks.length && rnd.chance(0.7) ? rnd.pick(locks) : { id: rnd.bytes32(), state: 0 };
        const submitter = rnd.pick([...EOAS, UNFUNDED]);
        if (l.token) touched = l.token;
        touchedLock = l.id;
        let r, predicted;
        if (action === "claim") {
          const others = locks.filter((x) => x.secret);
          const secret = rnd.weighted([[75, l.secret ?? rnd.bytes32()], [10, others.length ? rnd.pick(others).secret : rnd.bytes32()], [15, rnd.bytes32()]]);
          predicted = transaction(() => {
            if (l.state !== 1) return false;
            if (now >= l.expiry) return false;
            if (sha(secret) !== l.hashLock) return false;
            return pay(l, l.recipient);
          });
          r = await escrow.send(submitter, "claim", [l.id, secret]);
          if (l.state === 1) {
            if (now === l.expiry - 1) stat(r.ok ? "claim ok at expiry-1" : "claim reverted at expiry-1");
            if (now === l.expiry) stat(r.ok ? "claim ok AT expiry" : "claim refused at expiry");
            if (r.ok && submitter !== l.recipient) stat("claim submitted by a third party");
            if (r.ok && l.reusedHash) stat("claim ok on a reused hash lock");
            if (!r.ok && kind[l.token] === "blk") stat("claim blocked by token blocklist");
          }
          log.push(`t=${now} claim ${l.id.slice(0, 10)} (expiry ${l.expiry}) by ${submitter} => ${r.ok ? "ok" : revertName(r.error)}`);
          if (predicted) {
            l.state = 2; l.payouts++; l.revealed = secret;
            const credited = l.token === NATIVE && receives(l.recipient) === "credit";
            if (credited) stat("claim credited instead of paid");
            const evs = checkEvents(r, credited ? "NativeCredited,Claimed" : "Claimed");
            const c = evs.at(-1).args;
            if (c.lockId !== l.id || c.secret !== secret || lc(c.submitter) !== lc(submitter)) fail("Claimed event differs");
            if (credited && (lc(evs[0].args.account) !== lc(l.recipient) || evs[0].args.amount !== l.amount)) fail("NativeCredited event differs");
          } else checkEvents(r);
        } else {
          predicted = transaction(() => {
            if (l.state !== 1) return false;
            if (now < l.expiry) return false;
            return pay(l, l.sender);
          });
          r = await escrow.send(submitter, "refund", [l.id]);
          if (l.state === 1) {
            if (now === l.expiry - 1) stat(r.ok ? "refund ok at expiry-1" : "refund refused at expiry-1");
            if (now === l.expiry) stat(r.ok ? "refund ok at expiry" : "refund reverted at expiry");
            if (!r.ok && now >= l.expiry && kind[l.token] === "blk") stat("refund blocked by token blocklist");
          }
          log.push(`t=${now} refund ${l.id.slice(0, 10)} (expiry ${l.expiry}) by ${submitter} => ${r.ok ? "ok" : revertName(r.error)}`);
          if (predicted) {
            l.state = 3; l.payouts++;
            const credited = l.token === NATIVE && receives(l.sender) === "credit";
            if (credited) stat("refund credited instead of paid");
            const evs = checkEvents(r, credited ? "NativeCredited,Refunded" : "Refunded");
            if (evs.at(-1).args.lockId !== l.id || lc(evs.at(-1).args.submitter) !== lc(submitter)) fail("Refunded event differs");
          } else checkEvents(r);
        }
        await compare(action, predicted, r);
      } else if (action === "withdraw") {
        const withCredit = [rejecter.address, burner.address].filter((a) => credit[idx[lc(a)]] > 0n);
        const who = withCredit.length && rnd.chance(0.7) ? rnd.pick(withCredit) : rnd.weighted([[3, rejecter.address], [2, burner.address], [2, attacker.address], [2, rnd.pick(EOAS)]]);
        const to = rnd.weighted([[5, rnd.pick(EOAS)], [2, heavy.address], [1, rejecter.address], [1, burner.address], [1, attacker.address], [1, ZERO]]);
        const i = idx[lc(who)];
        const predicted = transaction(() => {
          if (credit[i] === 0n) return false;
          if (lc(to) === lc(ZERO)) return false;
          if (!acceptsFullGas(to)) return false;
          move(NATIVE, escrow.address, to, credit[i]);
          credit[i] = 0n;
          return true;
        });
        let r;
        if (EOAS.includes(who)) r = await escrow.send(who, "withdrawNativeCredit", [to]);
        else if (lc(who) === lc(attacker.address)) r = await attacker.send(DEPLOYER, "withdraw", [to]);
        else r = await evm.bind("EthRejecter", who).send(DEPLOYER, "withdraw", [escrow.address, to], 0n, lc(to) === lc(burner.address) ? 1_000_000n : undefined);
        log.push(`t=${now} withdraw credit of ${who} to ${to} => ${r.ok ? "ok" : revertName(r.error)}`);
        checkEvents(r, predicted ? "NativeCreditWithdrawn" : undefined);
        if (r.ok) stat("credit withdrawn");
        await compare("withdraw", predicted, r);
      } else if (action === "warp") {
        const open = locks.filter((l) => l.state === 1 && l.expiry > now);
        let target;
        const w = rnd.weighted([[35, "expiry-1"], [35, "expiry"], [20, "small"], [10, "big"]]);
        if ((w === "expiry-1" || w === "expiry") && open.length) target = rnd.pick(open).expiry - (w === "expiry-1" ? 1 : 0);
        else target = now + (w === "big" ? MAX + rnd.int(MAX) : 1 + rnd.int(3 * 3600));
        if (target > now) evm.setClock(target);
        log.push(`warp to ${evm.now()} (${w})`);
      } else if (action === "sanction") {
        const who = rnd.pick([...EOAS, attacker.address, rejecter.address, heavy.address]);
        const v = !sanctioned.has(lc(who));
        const r = await oracle.send(DEPLOYER, "set", [who, v]);
        if (!r.ok) fail("oracle set failed");
        v ? sanctioned.add(lc(who)) : sanctioned.delete(lc(who));
        log.push(`t=${now} sanction ${who} = ${v}`);
        await compare("sanction", true, r);
      } else if (action === "block") {
        const who = rnd.weighted([[8, rnd.pick(EOAS)], [1, escrow.address], [1, heavy.address]]);
        const v = !blocked.has(lc(who));
        touched = blk.address;
        const r = await blk.send(DEPLOYER, "setBlocked", [who, v]);
        v ? blocked.add(lc(who)) : blocked.delete(lc(who));
        log.push(`t=${now} blocklist ${who} = ${v}`);
        await compare("block", true, r);
      } else if (action === "arm") {
        const cand = locks.filter((l) => l.secret && l.state === 1);
        const l = cand.length ? rnd.pick(cand) : null;
        armed = l;
        const r = await attacker.send(DEPLOYER, "arm", [escrow.address, l ? l.id : ZERO32, l ? l.secret : ZERO32, l ? l.token : ZERO]);
        log.push(`t=${now} arm attacker with ${l ? l.id.slice(0, 10) : "nothing"}`);
        await compare("arm", true, r);
      } else if (action === "sendEth") {
        const r = await evm.send(rnd.pick(EOAS), escrow.address, "0x", 1n);
        log.push(`t=${now} send 1 wei straight to the escrow => ${r.ok ? "ok" : "reverted"}`);
        await compare("sendEth", false, r);
      }
    }
    void armed;
    reentryAttempts += await attacker.read("attempts");
    if (!lastFull) {
      stepNo = STEPS; // final full check of every token, whatever the last step was
      await compare("end of sequence", true, { ok: true });
    }
  }

  console.log(`time in chain reads: ${Math.round(prof.probe / 1000)} s`);
  console.log(`actions: ${JSON.stringify(counts)}`);
  console.log(`outcomes: ${JSON.stringify(Object.fromEntries(Object.entries(stats).sort()))}`);
  console.log(`re-entry attempts by the attacker contract (all failed): ${reentryAttempts}`);
  console.log(`fuzz done: seed ${SEED}, ${SEQS} sequences, ${steps} checked steps, all invariants held`);
  assert.ok(steps > 0);
});
