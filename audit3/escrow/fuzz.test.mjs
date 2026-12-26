// Stateful property-based fuzz test of SwapEscrow, third review: extends audit/escrow/fuzz.test.mjs
// with claimTo, refundTo and pushNativeCredit, hostile payees, more token kinds, contract parties,
// forced ETH and token donations, and exact revert-reason prediction (differential test against a
// reference model written from the contract's documentation, not from its code).
//
//   node --test audit3/escrow/fuzz.test.mjs
//   FUZZ_SEED=1234 FUZZ_SEQS=5000 FUZZ_STEPS=40 node --test audit3/escrow/fuzz.test.mjs
//   ESCROW_BUILD=viair node --test audit3/escrow/fuzz.test.mjs     (same sequences, via-IR bytecode)
//
// Actors. EOAs (five funded, one with ETH only); Party contracts (one accepts ETH and re-enters every
// mutating escrow function from receive() and from token hooks, one refuses ETH but can make calls);
// EthRejecter (refuses), a gas burner, HeavyReceiver (needs > 50k gas), ReturnBomb (120 kB of return
// data), SelfDestructPayee (self-destructs into the escrow on every payment), precompiles 0x01..0x0a,
// the oracle and an unlisted token (no receive()), plus the always-refused payees (zero, the escrow,
// the NATIVE marker, every accepted token).
//
// Tokens. ETH; standard 18 and 6 decimals; 0 and 36 decimals; a token with cap 2^256-1; no-return
// (USDT style); transfer-hook (re-entrant, ERC-777 style); blocklist on the destination; USDC-like
// (pausable, blocklist on caller, source and destination); 1 % fee on transfer; one unlisted token.
//
// The model predicts for every transaction the exact outcome (success, or the escrow's custom error
// that must come first) and every balance, credit, lock field, secret and event. Checked after every
// step for the touched token and lock, and every 10th step and at the end of each sequence for all:
//   - exact balances for every tracked account and token; per-token conservation;
//   - escrow solvency: balance >= open locks (+ outstanding credits for ETH);
//   - each lock paid at most once; only its recipient (claim), the recipient's chosen payee
//     (claimTo by the recipient), its sender (refund) or the sender's payee (refundTo by the
//     sender) receive its funds;
//   - getLock / secretOf / Locked / Claimed / Refunded / Redirected / NativeCredited /
//     NativeCreditWithdrawn agree with the model (event order, every field);
//   - no re-entrant call into the escrow ever succeeds (Party.successes stays 0).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { auditEvm, art, NATIVE, ZERO, ZERO32, precompile, revertName } from "./lib.mjs";

const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));
const SEQS = Number(process.env.FUZZ_SEQS ?? 1000);
const STEPS = Number(process.env.FUZZ_STEPS ?? 30);
const BUILD = process.env.ESCROW_BUILD ?? "default";
const MIN = 30 * 60, MAX = 7 * 24 * 3600;
const U256 = 2n ** 256n - 1n;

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
    for (let i = 0; i < 8; i++) v = (v << 32n) | BigInt(int(2 ** 32));
    return maxIncl === U256 ? v : v % (maxIncl + 1n);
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
const J = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

test(`escrow invariants hold over random sequences (seed ${SEED}, build ${BUILD})`, { timeout: 4 * 3_600_000 }, async () => {
  console.log(`fuzz seed ${SEED}, ${SEQS} sequences x ${STEPS} steps, escrow build ${BUILD} (reproduce: FUZZ_SEED=${SEED} FUZZ_SEQS=${SEQS} FUZZ_STEPS=${STEPS} ESCROW_BUILD=${BUILD})`);
  const t0 = performance.now();
  const evm = await auditEvm();
  const A = evm.accounts;
  const DEPLOYER = A[0];

  // ------------------------------------------------------------ deployment
  const std = await evm.deploy("MockToken", ["Std", "STD", 18]);
  const usd6 = await evm.deploy("MockToken", ["USD", "USD", 6]);
  const dec0 = await evm.deploy("AToken", [0]);
  const dec36 = await evm.deploy("AToken", [36]);
  const maxc = await evm.deploy("AToken", [18]);
  const noret = await evm.deploy("NoReturnToken");
  const hook = await evm.deploy("HookToken");
  const blk = await evm.deploy("BlocklistToken");
  const ulike = await evm.deploy("UsdcLike");
  const fee = await evm.deploy("FeeOnTransferToken");
  const unlisted = await evm.deploy("MockToken", ["Un", "UN", 18]);
  const oracle = await evm.deploy("MockSanctions");
  const caps = {
    [NATIVE]: 5n * 10n ** 18n, [std.address]: 10n ** 24n, [usd6.address]: 10n ** 10n, [dec0.address]: 10n, [dec36.address]: 10n ** 40n,
    [maxc.address]: U256, [noret.address]: 10n ** 12n, [hook.address]: 10n ** 24n, [blk.address]: 10n ** 12n, [ulike.address]: 10n ** 12n, [fee.address]: 10n ** 24n,
  };
  const listed = Object.keys(caps);
  const escrow = await evm.deploy("SwapEscrow", [oracle.address, listed, listed.map((t) => caps[t])]);
  const attacker = await evm.deploy("Party");
  const partyRej = await evm.deploy("Party");
  await partyRej.send(DEPLOYER, "setRejectEth", [true]);
  const rejecter = await evm.deploy("EthRejecter");
  const burner = await evm.deploy("EthRejecter");
  await burner.send(DEPLOYER, "setBurn", [true]);
  const heavy = await evm.deploy("HeavyReceiver");
  const bomb = await evm.deploy("ReturnBomb");
  const sdp = await evm.deploy("SelfDestructPayee", [escrow.address]);
  const probe = await evm.deploy("Probe");
  for (const p of [attacker, partyRej]) await p.send(DEPLOYER, "arm", [escrow.address, ZERO32, ZERO32]);
  await hook.send(DEPLOYER, "setHook", [attacker.address]);
  const PRE = Array.from({ length: 10 }, (_, i) => precompile(i + 1));

  const EOAS = [A[1], A[2], A[3], A[4], A[5]];
  const UNFUNDED = A[6]; // ETH only: no tokens, no approvals
  const PARTIES = [attacker.address, partyRej.address];
  const tokenObjs = [std, usd6, dec0, dec36, maxc, noret, hook, blk, ulike, fee, unlisted];
  const CONTRACT_TOKENS = [std, ulike, blk]; // tokens the Party contracts hold and lock
  for (const who of EOAS) {
    for (const t of tokenObjs) {
      await t.send(DEPLOYER, "mint", [who, t === maxc ? U256 / 8n : t === dec0 ? 1000n : 10n ** 45n]);
      await t.send(who, "approve", [escrow.address, U256]);
    }
  }
  for (const p of [attacker, partyRej]) {
    for (const t of CONTRACT_TOKENS) {
      await t.send(DEPLOYER, "mint", [p.address, 10n ** 30n]);
      await p.send(DEPLOYER, "approve", [t.address, escrow.address]);
    }
  }
  const TOKENS = [NATIVE, ...tokenObjs.map((t) => t.address)];
  const kind = Object.fromEntries([
    [NATIVE, "native"], [std.address, "std"], [usd6.address, "usd6"], [dec0.address, "dec0"], [dec36.address, "dec36"], [maxc.address, "max"],
    [noret.address, "noret"], [hook.address, "hook"], [blk.address, "blk"], [ulike.address, "ulike"], [fee.address, "fee"], [unlisted.address, "unlisted"],
  ]);
  const ACCOUNTS = [DEPLOYER, ...EOAS, UNFUNDED, ...PARTIES, rejecter.address, burner.address, heavy.address, bomb.address, sdp.address, oracle.address, ...PRE, NATIVE, escrow.address, ...tokenObjs.map((t) => t.address)];
  const idx = Object.fromEntries(ACCOUNTS.map((a, i) => [lc(a), i]));
  const isListed = (a) => listed.some((t) => lc(t) === lc(a));
  const isTokenContract = (a) => tokenObjs.some((t) => lc(t.address) === lc(a));
  const is = (a, b) => lc(a) === lc(b);
  // How a native payment to `to` ends. With 50 000 gas (claim / refund and their -To variants):
  const paidWith50k = (to) => {
    if ([partyRej.address, rejecter.address, burner.address, heavy.address, oracle.address, PRE[8], PRE[9]].some((x) => is(x, to))) return false;
    if (isTokenContract(to)) return false;
    return true; // EOAs, the attacker, ReturnBomb, SelfDestructPayee, precompiles 0x01..0x08, NATIVE
  };
  // With all the gas (withdrawNativeCredit's `to`, pushNativeCredit's account):
  const paidFullGas = (to) => {
    if ([partyRej.address, rejecter.address, burner.address, oracle.address, PRE[8], PRE[9], escrow.address].some((x) => is(x, to))) return false;
    if (isTokenContract(to)) return false;
    return true;
  };
  const RECIPIENTS = [...EOAS, UNFUNDED, ...PARTIES, rejecter.address, burner.address, heavy.address, bomb.address, sdp.address, oracle.address, ...PRE, unlisted.address];
  const BAD_PAYEES = [ZERO, escrow.address, NATIVE, ...listed.filter((t) => t !== NATIVE)];
  const PAYEES = [...RECIPIENTS, ...BAD_PAYEES];
  const probeAbi = art("Probe").abi;
  const forcedTotal = { eth: 0n };

  async function readChain(ids, toks = TOKENS) {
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
  let steps = 0, txs = 0;
  const counts = {};
  const stats = {};
  const stat = (k) => { stats[k] = (stats[k] ?? 0) + 1; };
  let reentryAttempts = 0n;

  for (let seq = 0; seq < SEQS; seq++) {
    await evm.revert(snap);
    snap = await evm.snapshot();
    evm.setClock(snap0Clock);

    // ---------------------------------------------------------- model
    let bal = Object.fromEntries(TOKENS.map((t) => [t, [...base.bal[t]]]));
    let credit = [...base.credits];
    const locks = [];
    const nonce = {};
    const sanctioned = new Set();
    const blocked = new Set(); // BlocklistToken (destination only)
    const ublocked = new Set(); // UsdcLike (caller, source, destination)
    let upaused = false;
    const log = [];
    const eventCount = {};

    const B = (t, a) => bal[t][idx[lc(a)]];
    const move = (t, from, to, v) => { bal[t][idx[lc(from)]] -= v; bal[t][idx[lc(to)]] += v; };
    const fail = (msg) => {
      throw new Error(`${msg}\n  seed ${SEED}, sequence ${seq}, step ${log.length}, build ${BUILD}\n  steps:\n    ${log.join("\n    ")}`);
    };

    // Model of one token transfer made by the escrow (msg.sender = escrow). Returns an error or null.
    function tokenMove(t, from, to, v) {
      const k = kind[t];
      if (k === "blk" && blocked.has(lc(to))) return "TransferFailed";
      if (k === "ulike" && (upaused || ublocked.has(lc(escrow.address)) || ublocked.has(lc(from)) || ublocked.has(lc(to)))) return "TransferFailed";
      if (B(t, from) < v) return "TransferFailed";
      if (k === "fee") {
        const cut = v / 100n;
        bal[t][idx[lc(from)]] -= v;
        bal[t][idx[lc(to)]] += v - cut;
        burned[t] = (burned[t] ?? 0n) + cut;
        return null;
      }
      move(t, from, to, v);
      return null;
    }
    const burned = {};

    // Pays a lock's funds to `to` (50k-gas native call). Returns an error name or null; for ETH,
    // returns the expected event prefix in `out`.
    function pay(l, to, out) {
      if (l.token === NATIVE) {
        if (paidWith50k(to)) {
          move(NATIVE, escrow.address, to, l.amount);
          if (is(to, sdp.address)) move(NATIVE, sdp.address, escrow.address, B(NATIVE, sdp.address)); // forwarded straight back
          out.credited = false;
        } else {
          credit[idx[lc(to)]] += l.amount;
          out.credited = true;
        }
        return null;
      }
      out.credited = false;
      return tokenMove(l.token, escrow.address, to, l.amount);
    }

    // Applies a model transition atomically: on a predicted error nothing changes.
    function transaction(fn) {
      const saved = { bal: Object.fromEntries(TOKENS.map((t) => [t, [...bal[t]]])), credit: [...credit], burned: { ...burned } };
      const err = fn();
      if (err) {
        bal = saved.bal;
        credit = saved.credit;
        for (const k of Object.keys(burned)) delete burned[k];
        Object.assign(burned, saved.burned);
      }
      return err;
    }

    function events(r) {
      const evs = r.ok ? escrow.events(r.receipt) : [];
      for (const e of evs) {
        if (e.eventName === "Claimed" || e.eventName === "Refunded") {
          const k = e.args.lockId;
          eventCount[k] = (eventCount[k] ?? 0) + 1;
          if (eventCount[k] > 1) fail(`second payout event for lock ${k}`);
        }
      }
      return evs;
    }
    function expectEvents(evs, names) {
      const got = evs.map((e) => e.eventName).join(",");
      if (got !== names) fail(`events ${got || "(none)"} != expected ${names || "(none)"}`);
    }

    let touched = [NATIVE], touchedLock = null, stepNo = 0, lastFull = false;
    async function compare(stepName, predictedErr, r) {
      txs++;
      const got = r.ok ? null : revertName(r.error);
      if ((predictedErr === null) !== r.ok) fail(`${stepName}: model predicted ${predictedErr ?? "success"}, chain ${r.ok ? "succeeded" : `reverted (${got})`}`);
      if (predictedErr && predictedErr !== "*" && got !== predictedErr) fail(`${stepName}: model predicted revert ${predictedErr}, chain reverted with ${got}`);
      await check();
    }
    async function check() {
      const full = stepNo % 10 === 9 || stepNo === STEPS;
      lastFull = full;
      const toks = full ? TOKENS : [...new Set(touched)];
      const checked = full ? locks : locks.filter((l) => l.id === touchedLock);
      const ch = await readChain(checked.map((l) => l.id), toks);
      if (full) for (const p of [attacker, partyRej]) if ((await p.read("successes")) !== 0n) fail("a re-entrant call into the escrow succeeded");
      for (const t of toks) {
        let sum = 0n;
        for (let i = 0; i < ACCOUNTS.length; i++) {
          sum += ch.bal[t][i];
          if (ch.bal[t][i] !== bal[t][i]) fail(`balance mismatch token ${kind[t]} account ${ACCOUNTS[i]}: chain ${ch.bal[t][i]} model ${bal[t][i]}`);
        }
        if (sum + (burned[t] ?? 0n) !== totals[t]) fail(`conservation broken for ${kind[t]}: ${sum} + burned ${burned[t] ?? 0n} != ${totals[t]}`);
        const open = locks.filter((l) => l.state === 1 && l.token === t).reduce((s, l) => s + l.amount, 0n);
        const owed = open + (t === NATIVE ? ch.credits.reduce((s, x) => s + x, 0n) : 0n);
        if (ch.bal[t][idx[lc(escrow.address)]] < owed) fail(`escrow insolvent for ${kind[t]}: holds ${ch.bal[t][idx[lc(escrow.address)]]}, owes ${owed}`);
      }
      for (let i = 0; i < ACCOUNTS.length; i++) if (ch.credits[i] !== credit[i]) fail(`credit mismatch ${ACCOUNTS[i]}: chain ${ch.credits[i]} model ${credit[i]}`);
      checked.forEach((l, i) => {
        const c = ch.locks[i];
        if (!is(c.sender, l.sender) || !is(c.recipient, l.recipient) || !is(c.token, l.token) || c.amount !== l.amount || c.hashLock !== l.hashLock || Number(c.expiry) !== l.expiry || Number(c.state) !== l.state) {
          fail(`lock ${l.id} differs from model: ${J(c)}`);
        }
        if (l.payouts > 1) fail(`lock ${l.id} paid ${l.payouts} times`);
        const want = l.state === 2 ? l.revealed : ZERO32;
        if (ch.secrets[i] !== want) fail(`secretOf(${l.id}) = ${ch.secrets[i]}, expected ${want}`);
        if (l.state === 2 && sha(ch.secrets[i]) !== l.hashLock) fail(`secretOf does not open the hash lock of ${l.id}`);
      });
      steps++;
    }

    // Sends a call as `caller`: an EOA directly, a Party contract through its do* functions.
    async function asCaller(caller, fn, args, value = 0n, gas) {
      const party = is(caller, attacker.address) ? attacker : is(caller, partyRej.address) ? partyRej : null;
      if (!party) return escrow.send(caller, fn, args, value, gas);
      const map = { lock: "doLock", claim: "doClaim", claimTo: "doClaimTo", refundTo: "doRefundTo", withdrawNativeCredit: "doWithdraw", pushNativeCredit: "doPush" };
      return party.send(DEPLOYER, map[fn], args, value, gas);
    }

    function pickLock(want) {
      const now = evm.now();
      const open = locks.filter((l) => l.state === 1);
      const ripe = open.filter((l) => (want === "claim" ? now < l.expiry : now >= l.expiry));
      if (rnd.chance(0.7) && ripe.length) return rnd.pick(ripe);
      if (rnd.chance(0.6) && open.length) return rnd.pick(open);
      if (locks.length && rnd.chance(0.7)) return rnd.pick(locks);
      return { id: rnd.bytes32(), state: 0, expiry: 0 };
    }
    function pickSecret(l) {
      const others = locks.filter((x) => x.secret);
      return rnd.weighted([[78, l.secret ?? rnd.bytes32()], [10, others.length ? rnd.pick(others).secret : rnd.bytes32()], [12, rnd.bytes32()]]);
    }
    function pickPayee() {
      return rnd.weighted([[30, rnd.pick(EOAS)], [6, attacker.address], [5, partyRej.address], [4, rejecter.address], [3, burner.address], [7, heavy.address], [3, bomb.address], [4, sdp.address], [2, oracle.address], [2, unlisted.address], [6, rnd.pick(PRE)], [2, UNFUNDED], [9, rnd.pick(BAD_PAYEES)]]);
    }
    const callable = (a) => EOAS.includes(a) || is(a, UNFUNDED) || PARTIES.some((p) => is(p, a));

    for (let step = 0; step < STEPS; step++) {
      stepNo = step;
      touched = [NATIVE];
      touchedLock = null;
      lastFull = false;
      const now = evm.now();
      const action = rnd.weighted([[30, "lock"], [14, "claim"], [10, "claimTo"], [10, "refund"], [8, "refundTo"], [5, "withdraw"], [6, "push"], [9, "warp"], [2, "sanction"], [3, "block"], [1, "pause"], [2, "arm"], [1, "sendEth"], [1, "forceEth"], [1, "donate"]]);
      counts[action] = (counts[action] ?? 0) + 1;

      if (action === "lock") {
        const via = rnd.weighted([[85, "eoa"], [10, "party"], [5, "rejecter"]]);
        let token;
        if (via === "rejecter") token = NATIVE;
        else if (via === "party") token = rnd.chance(0.5) ? NATIVE : rnd.pick(CONTRACT_TOKENS).address;
        else token = rnd.weighted([[24, NATIVE], [10, std.address], [8, usd6.address], [4, dec0.address], [4, dec36.address], [4, maxc.address], [7, noret.address], [7, hook.address], [8, blk.address], [10, ulike.address], [4, fee.address], [3, unlisted.address]]);
        const sender = via === "rejecter" ? rejecter.address : via === "party" ? rnd.pick(PARTIES) : rnd.chance(0.05) ? UNFUNDED : rnd.pick(EOAS);
        const recipient = rnd.weighted([[50, rnd.pick(EOAS)], [8, rnd.pick(PARTIES)], [4, rejecter.address], [3, burner.address], [8, heavy.address], [2, bomb.address], [3, sdp.address], [4, rnd.pick(PRE)], [2, UNFUNDED], [1, oracle.address], [1, unlisted.address], [2, sender], [6, rnd.pick(BAD_PAYEES)], [2, rnd.pick(RECIPIENTS)]]);
        const cap = caps[token] ?? 10n ** 18n;
        const amount = rnd.weighted([[5, 0n], [10, 1n], [50, 1n + rnd.big(cap - 1n)], [15, cap], [5, cap === U256 ? U256 : cap + 1n], [10, rnd.big(cap / 1000n)], [5, 99n]]);
        let secret = null, hashLock;
        const reuse = locks.filter((l) => l.secret);
        const hsel = rnd.weighted([[70, "fresh"], [14, "reuse"], [8, "unknown"], [5, "zero"], [3, "zeroSecret"]]);
        if (hsel === "reuse" && reuse.length) { const l = rnd.pick(reuse); secret = l.secret; hashLock = l.hashLock; }
        else if (hsel === "unknown") hashLock = rnd.bytes32();
        else if (hsel === "zero") hashLock = ZERO32;
        else if (hsel === "zeroSecret") { secret = ZERO32; hashLock = sha(ZERO32); }
        else { secret = rnd.bytes32(); hashLock = sha(secret); }
        const expiry = now + rnd.weighted([[4, MIN - 1], [8, MIN], [66, MIN + rnd.int(MAX - MIN)], [8, MAX], [4, MAX + 1], [10, MIN + rnd.int(4 * 3600)]]);
        let value = 0n;
        if (token === NATIVE && via === "rejecter") value = amount; // lockNative locks exactly msg.value
        else if (token === NATIVE) value = rnd.weighted([[85, amount], [5, amount + 1n], [5, amount > 0n ? amount - 1n : 0n], [5, 0n]]);
        else if (rnd.chance(0.06)) value = 1n;
        const payer = via === "eoa" ? sender : DEPLOYER;
        touched = [token, NATIVE];

        const predicted = transaction(() => {
          if (!caps[token]) return "TokenNotAccepted";
          if (is(recipient, ZERO)) return "ZeroAddress";
          if (is(recipient, escrow.address) || is(recipient, NATIVE) || isListed(recipient)) return "BadRecipient";
          if (amount === 0n) return "ZeroAmount";
          if (amount > caps[token]) return "AboveCap";
          if (hashLock === ZERO32) return "BadHashLock";
          if (expiry < now + MIN || expiry > now + MAX) return "BadExpiry";
          if (sanctioned.has(lc(sender))) return "Screened";
          if (sanctioned.has(lc(recipient))) return "Screened";
          if (token === NATIVE) {
            if (value !== amount) return "UnexpectedTokenAmount";
            move(NATIVE, payer, escrow.address, value);
            return null;
          }
          if (value !== 0n) return "UnexpectedTokenAmount";
          if (is(sender, UNFUNDED)) return "TransferFailed"; // no allowance, no balance
          const before = B(token, escrow.address);
          const e = tokenMove(token, sender, escrow.address, amount);
          if (e) return e;
          if (B(token, escrow.address) - before !== amount) return "UnexpectedTokenAmount";
          return null;
        });

        let r;
        if (via === "rejecter") r = await rejecter.send(DEPLOYER, "lockNative", [escrow.address, recipient, hashLock, BigInt(expiry)], value);
        else r = await asCaller(sender, "lock", [token, recipient, amount, hashLock, BigInt(expiry)], value);
        if (r.ok) stat(`lock ok ${kind[token]} via ${via}`);
        log.push(`t=${now} lock ${kind[token]} via ${via} from ${sender} to ${recipient} amount ${amount} value ${value} hash ${hsel} expiry +${expiry - now} => ${r.ok ? "ok" : revertName(r.error)}`);
        const evs = events(r);
        if (predicted === null) {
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
            expectEvents(evs, "Locked");
            const a = evs[0].args;
            if (a.lockId !== id || !is(a.sender, sender) || !is(a.recipient, recipient) || !is(a.token, token) || a.amount !== amount || a.hashLock !== hashLock || Number(a.expiry) !== expiry) fail(`Locked event differs from the lock: ${J(a)}`);
          }
        }
        if (predicted === "Screened" && !r.ok) stat("lock screened");
        await compare("lock", predicted, r);
      } else if (action === "claim" || action === "claimTo") {
        const l = pickLock("claim");
        const secret = pickSecret(l);
        const redirect = action === "claimTo";
        let caller;
        if (redirect) caller = l.recipient && callable(l.recipient) && rnd.chance(0.75) ? l.recipient : rnd.pick([...EOAS, ...PARTIES]);
        else caller = rnd.chance(0.1) ? attacker.address : rnd.pick([...EOAS, UNFUNDED]);
        const to = redirect ? (rnd.chance(0.1) ? l.recipient ?? pickPayee() : pickPayee()) : l.recipient;
        if (l.token) touched = [l.token, NATIVE];
        touchedLock = l.id;
        const out = {};
        const predicted = transaction(() => {
          if (l.state !== 1) return "NotOpen";
          if (now >= l.expiry) return "Expired";
          if (sha(secret) !== l.hashLock) return "WrongSecret";
          if (redirect) {
            if (!is(caller, l.recipient)) return "NotParty";
            if (is(to, ZERO)) return "ZeroAddress";
            if (is(to, escrow.address) || is(to, NATIVE) || isListed(to)) return "BadRecipient";
          }
          return pay(l, to, out);
        });
        const r = redirect ? await asCaller(caller, "claimTo", [l.id, secret, to]) : await asCaller(caller, "claim", [l.id, secret]);
        log.push(`t=${now} ${action} ${l.id.slice(0, 10)} (${kind[l.token] ?? "?"}, expiry ${l.expiry}) by ${caller}${redirect ? ` to ${to}` : ""} => ${r.ok ? "ok" : revertName(r.error)}`);
        const evs = events(r);
        if (predicted === null) {
          l.state = 2; l.payouts++; l.revealed = secret; l.paidTo = to;
          stat(`${action} ok ${out.credited ? "credited" : "paid"}`);
          if (redirect && !is(to, l.recipient)) stat("claimTo to another address");
          if (!redirect && !is(caller, l.recipient)) stat("claim by a third party");
          if (secret === ZERO32) stat("claim with the all-zero secret (secretOf reads as unclaimed)");
          expectEvents(evs, [out.credited ? "NativeCredited" : null, "Claimed", redirect ? "Redirected" : null].filter(Boolean).join(","));
          const c = evs.find((e) => e.eventName === "Claimed").args;
          if (c.lockId !== l.id || c.secret !== secret || !is(c.submitter, caller)) fail(`Claimed event differs: ${J(c)}`);
          if (out.credited) { const n = evs[0].args; if (!is(n.account, to) || n.amount !== l.amount) fail(`NativeCredited differs: ${J(n)}`); }
          if (redirect) { const d = evs.at(-1).args; if (d.lockId !== l.id || !is(d.to, to)) fail(`Redirected differs: ${J(d)}`); }
        } else {
          stat(`${action} refused ${predicted}`);
          if (l.state === 1 && now === l.expiry) stat("claim refused exactly at expiry");
        }
        if (l.state === 1 && now === l.expiry - 1 && predicted === null) stat("claim ok at expiry-1");
        await compare(action, predicted, r);
      } else if (action === "refund" || action === "refundTo") {
        const l = pickLock("refund");
        const redirect = action === "refundTo";
        let caller;
        if (redirect) caller = l.sender && callable(l.sender) && rnd.chance(0.75) ? l.sender : rnd.pick([...EOAS, ...PARTIES]);
        else caller = rnd.pick([...EOAS, UNFUNDED]);
        const to = redirect ? (rnd.chance(0.1) ? l.sender ?? pickPayee() : pickPayee()) : l.sender;
        if (l.token) touched = [l.token, NATIVE];
        touchedLock = l.id;
        const out = {};
        const predicted = transaction(() => {
          if (l.state !== 1) return "NotOpen";
          if (now < l.expiry) return "NotExpired";
          if (redirect) {
            if (!is(caller, l.sender)) return "NotParty";
            if (is(to, ZERO)) return "ZeroAddress";
            if (is(to, escrow.address) || is(to, NATIVE) || isListed(to)) return "BadRecipient";
          }
          return pay(l, to, out);
        });
        const r = redirect ? await asCaller(caller, "refundTo", [l.id, to]) : await escrow.send(caller, "refund", [l.id]);
        log.push(`t=${now} ${action} ${l.id.slice(0, 10)} (${kind[l.token] ?? "?"}, expiry ${l.expiry}) by ${caller}${redirect ? ` to ${to}` : ""} => ${r.ok ? "ok" : revertName(r.error)}`);
        const evs = events(r);
        if (predicted === null) {
          l.state = 3; l.payouts++; l.paidTo = to;
          stat(`${action} ok ${out.credited ? "credited" : "paid"}`);
          if (now === l.expiry) stat("refund ok exactly at expiry");
          expectEvents(evs, [out.credited ? "NativeCredited" : null, "Refunded", redirect ? "Redirected" : null].filter(Boolean).join(","));
          const c = evs.find((e) => e.eventName === "Refunded").args;
          if (c.lockId !== l.id || !is(c.submitter, caller)) fail(`Refunded event differs: ${J(c)}`);
          if (out.credited) { const n = evs[0].args; if (!is(n.account, to) || n.amount !== l.amount) fail(`NativeCredited differs: ${J(n)}`); }
          if (redirect) { const d = evs.at(-1).args; if (d.lockId !== l.id || !is(d.to, to)) fail(`Redirected differs: ${J(d)}`); }
        } else stat(`${action} refused ${predicted}`);
        await compare(action, predicted, r);
      } else if (action === "withdraw") {
        const withCredit = [...PARTIES, rejecter.address].filter((a) => credit[idx[lc(a)]] > 0n);
        const who = withCredit.length && rnd.chance(0.75) ? rnd.pick(withCredit) : rnd.pick([...PARTIES, rejecter.address, rnd.pick(EOAS)]);
        const to = pickPayee();
        const i = idx[lc(who)];
        let amount = 0n;
        const predicted = transaction(() => {
          if (credit[i] === 0n) return "ZeroAmount";
          if (is(to, ZERO)) return "ZeroAddress";
          if (!paidFullGas(to)) return "TransferFailed";
          amount = credit[i];
          move(NATIVE, escrow.address, to, amount);
          if (is(to, sdp.address)) move(NATIVE, sdp.address, escrow.address, B(NATIVE, sdp.address));
          credit[i] = 0n;
          return null;
        });
        const gas = is(to, burner.address) || to === PRE[8] || to === PRE[9] ? 1_000_000n : undefined;
        let r;
        if (is(who, rejecter.address)) r = await rejecter.send(DEPLOYER, "withdraw", [escrow.address, to], 0n, gas);
        else r = await asCaller(who, "withdrawNativeCredit", [to], 0n, gas);
        log.push(`t=${now} withdraw credit of ${who} to ${to} => ${r.ok ? "ok" : revertName(r.error)}`);
        const evs = events(r);
        if (predicted === null) {
          stat("credit withdrawn");
          expectEvents(evs, "NativeCreditWithdrawn");
          const a = evs[0].args;
          if (!is(a.account, who) || !is(a.to, to) || a.amount !== amount) fail(`NativeCreditWithdrawn differs: ${J(a)}`);
        } else stat(`withdraw refused ${predicted}`);
        await compare("withdraw", predicted, r);
      } else if (action === "push") {
        const withCredit = ACCOUNTS.filter((a) => credit[idx[lc(a)]] > 0n);
        const account = withCredit.length && rnd.chance(0.8) ? rnd.pick(withCredit) : pickPayee();
        const submitter = rnd.chance(0.15) ? attacker.address : rnd.pick([...EOAS, UNFUNDED]);
        const i = idx[lc(account)];
        let amount = 0n;
        const predicted = transaction(() => {
          if (i === undefined || credit[i] === 0n) return "ZeroAmount";
          if (!paidFullGas(account)) return "TransferFailed";
          amount = credit[i];
          move(NATIVE, escrow.address, account, amount);
          if (is(account, sdp.address)) move(NATIVE, sdp.address, escrow.address, B(NATIVE, sdp.address));
          credit[i] = 0n;
          return null;
        });
        const gas = is(account, burner.address) || account === PRE[8] || account === PRE[9] ? 1_000_000n : undefined;
        const r = await asCaller(submitter, "pushNativeCredit", [account], 0n, gas);
        log.push(`t=${now} push credit of ${account} by ${submitter} => ${r.ok ? "ok" : revertName(r.error)}`);
        const evs = events(r);
        if (predicted === null) {
          stat(`credit pushed to ${is(account, heavy.address) ? "heavy receiver" : is(account, sdp.address) ? "self-destructing payee" : "other"}`);
          expectEvents(evs, "NativeCreditWithdrawn");
          const a = evs[0].args;
          if (!is(a.account, account) || !is(a.to, account) || a.amount !== amount) fail(`NativeCreditWithdrawn (push) differs: ${J(a)}`);
        } else stat(`push refused ${predicted}`);
        await compare("push", predicted, r);
      } else if (action === "warp") {
        const open = locks.filter((l) => l.state === 1 && l.expiry > now);
        let target;
        const w = rnd.weighted([[35, "expiry-1"], [35, "expiry"], [20, "small"], [10, "big"]]);
        if ((w === "expiry-1" || w === "expiry") && open.length) target = rnd.pick(open).expiry - (w === "expiry-1" ? 1 : 0);
        else target = now + (w === "big" ? MAX + rnd.int(MAX) : 1 + rnd.int(3 * 3600));
        if (target > now) evm.setClock(target);
        log.push(`warp to ${evm.now()} (${w})`);
      } else if (action === "sanction") {
        const who = rnd.pick([...EOAS, ...PARTIES, rejecter.address, heavy.address, sdp.address]);
        const v = !sanctioned.has(lc(who));
        const r = await oracle.send(DEPLOYER, "set", [who, v]);
        v ? sanctioned.add(lc(who)) : sanctioned.delete(lc(who));
        log.push(`t=${now} sanction ${who} = ${v}`);
        await compare("sanction", null, r);
      } else if (action === "block") {
        const usdcLike = rnd.chance(0.55);
        const who = rnd.weighted([[8, rnd.pick(EOAS)], [2, rnd.pick(PARTIES)], [1, escrow.address], [1, heavy.address], [1, sdp.address]]);
        const set = usdcLike ? ublocked : blocked;
        const v = !set.has(lc(who));
        touched = [usdcLike ? ulike.address : blk.address];
        const r = await (usdcLike ? ulike : blk).send(DEPLOYER, "setBlocked", [who, v]);
        v ? set.add(lc(who)) : set.delete(lc(who));
        log.push(`t=${now} ${usdcLike ? "usdc-like" : "blocklist"} block ${who} = ${v}`);
        await compare("block", null, r);
      } else if (action === "pause") {
        upaused = !upaused;
        touched = [ulike.address];
        const r = await ulike.send(DEPLOYER, "setPaused", [upaused]);
        log.push(`t=${now} usdc-like paused = ${upaused}`);
        await compare("pause", null, r);
      } else if (action === "arm") {
        const cand = locks.filter((l) => l.secret && l.state === 1);
        const l = cand.length ? rnd.pick(cand) : null;
        const p = rnd.pick([attacker, partyRej]);
        const r = await p.send(DEPLOYER, "arm", [escrow.address, l ? l.id : ZERO32, l ? l.secret : ZERO32]);
        log.push(`t=${now} arm ${p.address} with ${l ? l.id.slice(0, 10) : "nothing"}`);
        await compare("arm", null, r);
      } else if (action === "sendEth") {
        const r = await evm.send(rnd.pick(EOAS), escrow.address, "0x", 1n);
        log.push(`t=${now} send 1 wei straight to the escrow => ${r.ok ? "ok" : "reverted"}`);
        await compare("sendEth", "empty revert", r);
      } else if (action === "forceEth") {
        const from = rnd.pick(EOAS);
        const v = 1n + rnd.big(10n ** 18n);
        const r = await evm.send(from, sdp.address, "0x", v);
        move(NATIVE, from, escrow.address, v); // self-destructs into the escrow
        forcedTotal.eth += v;
        log.push(`t=${now} force ${v} wei into the escrow through a self-destruct => ${r.ok ? "ok" : revertName(r.error)}`);
        stat("forced ETH into the escrow");
        await compare("forceEth", null, r);
      } else if (action === "donate") {
        const from = rnd.pick(EOAS);
        const t = rnd.pick([std, usd6, noret]);
        const v = 1n + rnd.big(10n ** 20n);
        touched = [t.address];
        const r = await t.send(from, "transfer", [escrow.address, v]);
        move(t.address, from, escrow.address, v);
        log.push(`t=${now} donate ${v} ${kind[t.address]} straight to the escrow => ${r.ok ? "ok" : revertName(r.error)}`);
        await compare("donate", null, r);
      }
    }
    for (const p of [attacker, partyRej]) reentryAttempts += await p.read("attempts");
    if (!lastFull) {
      stepNo = STEPS;
      await check();
    }
    if ((seq + 1) % 250 === 0) console.log(`progress: seed ${SEED}, ${seq + 1} sequences, ${txs} transactions, all invariants held so far, ${Math.round((performance.now() - t0) / 1000)} s`);
  }

  const secs = Math.round((performance.now() - t0) / 1000);
  console.log(`actions: ${J(counts)}`);
  console.log(`outcomes: ${J(Object.fromEntries(Object.entries(stats).sort()))}`);
  console.log(`re-entry attempts by the Party contracts (all failed): ${reentryAttempts}`);
  console.log(`fuzz done: seed ${SEED}, build ${BUILD}, ${SEQS} sequences x ${STEPS} steps, ${txs} transactions, ${steps} checked states, all invariants held, ${secs} s`);
  assert.ok(steps > 0);
});
