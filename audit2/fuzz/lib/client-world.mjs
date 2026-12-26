// The world the user's client is fuzzed in: a real escrow on an in-process EVM, an honest IceRoot
// chain model served through three relays (each honest, stale, lying, colluding or failing at every
// step), a board that carries any LOCKED message, and a resolver that is an adversary: it locks
// honestly or with a wrong field, at any time, and takes whatever the chains let it take the moment a
// secret becomes public. advance() runs on a record reloaded from JSON as the web app stores it.
//
// A run is a list of steps generated from a seed before anything executes (genRun), so a run can be
// replayed exactly from its trace and shrunk by deleting steps (runTrace, shrink).
import { readEvmLock, ESCROW_ABI, NATIVE } from "../../../src/evm.mjs";
import { advance, createMarket, takeQuote } from "../../../src/client/swap.mjs";
import { makeLocked } from "../../../src/board/events.mjs";
import { boardPublicKey, newBoardKey, signEvent } from "../../../src/board/nostr.mjs";
import { DEFAULT_TIMING, ROOT_ASSET_ID, strip0x, with0x } from "../../../src/protocol.mjs";
import { IceRootApi } from "../../../src/iceroot/api.mjs";
import { evmSetup, RESOLVER, USER, STRANGER, USER_ICE, RESOLVER_ICE, STRANGER_ICE, jsonRpcAccount } from "../../../audit/resolver-vs-user/helpers.mjs";
import { IceChain, Relay, registerRelay, sha256hex } from "./ice-node.mjs";
import { rng } from "./prng.mjs";

const T = DEFAULT_TIMING;
const GENESIS = "aa".repeat(32);
const ICE_CHAIN_ID = 17668;

// ---------------------------------------------------------------- the clock
// Date.now follows the EVM's latest block, so the client's own clock (claimSentAt, the resend wait,
// IceRoot status recency) and the chain agree, as they do in real life.
const realNow = Date.now.bind(Date);
export const wallClock = realNow;
let offsetMs = 0;
Date.now = () => realNow() + offsetMs;

// ---------------------------------------------------------------- one-time setup

let shared;
export async function world() {
  if (shared) return shared;
  const s = await evmSetup();
  const { evm } = s;
  // A public client whose receipt wait gives up quickly (a dropped transaction would otherwise
  // block for viem's 180 s default; the outcome, a throw, is the same).
  const pub = new Proxy(evm.pub, {
    get(t, k) {
      if (k === "waitForTransactionReceipt") return (args) => t.waitForTransactionReceipt({ ...args, timeout: 400, pollingInterval: 20 });
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const snap = await evm.provider.request({ method: "evm_snapshot", params: [] });
  shared = { ...s, pub, snap };
  return shared;
}

async function latestTs(evm) {
  return Number((await evm.pub.getBlock()).timestamp);
}
async function syncClock(evm) {
  offsetMs = (await latestTs(evm)) * 1000 - realNow();
}
async function evmTimeTo(evm, target) {
  const now = await latestTs(evm);
  if (target > now) {
    await evm.provider.request({ method: "evm_setNextBlockTimestamp", params: [target] });
    await evm.provider.request({ method: "evm_mine", params: [] });
  } else await evm.provider.request({ method: "evm_mine", params: [] });
  await syncClock(evm);
}
/** The chain's "now" as the client computes it (evmNow): the later of the next block's time and the clock. */
async function chainNow(evm) {
  const b = await evm.pub.getBlock({ blockTag: "pending" }).catch(() => evm.pub.getBlock());
  return Math.max(Number(b.timestamp), Math.floor(Date.now() / 1000));
}

// ---------------------------------------------------------------- run generation

const LOCK_LIES = [
  ["state", ["open", "claimed", "refunded", "weird"]], ["amount", ["+1", "-1", "num", "neg", "huge", ""]],
  ["sender", [USER_ICE, RESOLVER_ICE, STRANGER_ICE]], ["recipient", [USER_ICE, RESOLVER_ICE, STRANGER_ICE]],
  ["hash_lock", ["11".repeat(32), "zz"]], ["expiry_height", [500, -500, 2000, "str", "neg", "frac", "huge", "null"]],
  ["created", [-50, -5000, 50, "drop", "str", "neg"]], ["closed", [0, -10, "drop"]], ["secret", ["22".repeat(32), null]],
  ["expiry_final", [null]], ["asset", ["ab".repeat(32), "drop"]], ["kind", ["timelock", "swap"]], ["lock_id", ["cd".repeat(32)]],
  ["missing", [null]], ["garbage", [null, "x", 7]],
];
const STATUS_LIES = [["height", [40, -40, 200, -200, "str", "null", "neg"]], ["finalized", ["tip", "above", "null", "drop", 30, -30, 2000]], ["timestamp", ["old", "future"]], ["synced", [null]], ["chain_id", [null]], ["genesis", [null]]];
const LIST_LIES = [["hide", null], ["fake", "ef".repeat(32)], ["malformed", null], ["endless", null]];

function genLie(r) {
  const target = r.weighted([[5, "lock"], [3, "status"], [2, "list"]]);
  if (target === "lock") {
    const [field, vals] = r.pick(LOCK_LIES);
    return { kind: "lie", target, lockRef: r.pick(["user", "resolver", "any"]), field, value: r.pick(vals) };
  }
  if (target === "status") {
    const [field, vals] = r.pick(STATUS_LIES);
    return { kind: "lie", target, field, value: r.pick(vals) };
  }
  const [field, value] = r.pick(LIST_LIES);
  return { kind: "lie", target, field, value };
}

function genRelays(r, n, faultRate) {
  if (r.chance(faultRate * 0.15)) {
    // every relay tells the same lie (collusion, or one relay configured)
    const lie = genLie(r);
    return Array.from({ length: n }, () => lie);
  }
  if (r.chance(faultRate * 0.1)) {
    const back = r.int(1, 6), freshTs = r.chance(0.5);
    return Array.from({ length: n }, () => ({ kind: "stale", back, freshTs }));
  }
  return Array.from({ length: n }, () => {
    if (!r.chance(faultRate)) return { kind: "honest" };
    return r.weighted([
      [3, { kind: "stale", back: r.int(1, 6), freshTs: r.chance(0.5) }],
      [4, genLie(r)],
      [3, { kind: "fail", how: r.pick(["net", "500", "html"]) }],
    ]);
  });
}

const SELL_VARIANTS = ["honest", "honest", "honest", "amount", "amountMore", "token", "recipient", "hash", "sender", "expShort", "expEdge", "expLong"];
const BUY_VARIANTS = ["honest", "honest", "honest", "amount", "amountMore", "sender", "recipient", "asset", "kind", "hash", "expShort", "expEdge", "expGone", "notFinal"];

function genStep(r, run, i) {
  const s = { i };
  // time
  s.time = r.weighted([
    [3, { dt: r.int(0, 20) }], [5, { dt: r.int(20, 240) }], [3, { dt: r.int(240, 1800) }], [1, { dt: r.int(1800, 4 * 3600) }],
    [3, { boundary: r.pick(run.side === "sell" ? ["rlockReveal", "rlockResend", "rlockExpiry", "ulockExpiryFinal", "ulockExpiry"] : ["rlockMargin", "rlockExpiry", "rlockExpiryFinal", "ulockExpiry"]), off: r.int(-3, 3) }],
  ]);
  s.blockRate = r.weighted([[8, 1], [1, 0.5], [1, 0]]); // IceRoot blocks per 8 s slot (0: a stall)
  s.lag = r.weighted([[6, null], [3, r.int(0, 20)], [1, r.int(50, 300)]]); // finality lag
  // the resolver / environment
  s.adv = [];
  if (r.chance(run.side === "sell" ? 0.25 : 0.25)) s.adv.push({ a: "rlock", variant: r.pick(run.side === "sell" ? SELL_VARIANTS : BUY_VARIANTS), expOff: r.int(-200, 200) });
  if (r.chance(0.25)) s.adv.push({ a: "locked", ref: r.pick(["last", "first", "random", "user", "last", "last"]), signer: r.weighted([[4, "resolver"], [1, "other"], [1, "garbage"]]) });
  if (run.manualSell && i < 3 && r.chance(0.6)) s.adv.push({ a: "userLockManual" });
  s.greedy = r.chance(0.9); // the resolver takes what it can at once (else one step later)
  // relays
  s.relays = genRelays(r, run.nRelays, run.faultRate);
  // the user
  s.act = r.weighted([[2, "none"], [5, "full"], [1, "evm"], [1, "ice"]]);
  s.manualIce = run.manualIce;
  s.evmDrop = r.chance(0.12);
  s.frontrun = r.chance(0.05);
  s.iceDrop = r.chance(0.15);
  s.iceThrow = r.weighted([[17, null], [1, "before"], [2, "after"]]);
  s.checkPub = r.chance(0.3);
  s.reload = r.chance(0.5); // the page is reloaded before this step: the record comes from storage
  return s;
}

export function genRun(seed, opts = {}) {
  const r = rng(seed);
  const side = opts.side ?? r.pick(["sell", "buy"]);
  const run = {
    seed, side,
    token: r.pick(["usdc", "native"]),
    nRelays: r.weighted([[6, 3], [3, 2], [1, 1]]),
    faultRate: r.weighted([[2, 0], [4, 0.15], [3, 0.35], [1, 0.6]]),
    minConf: r.int(1, 3),
    manualSell: side === "sell" && r.chance(0.2),
    manualIce: r.chance(0.2),
    secret: r.hex(32), reqId: r.hex(32), quoteId: r.hex(32), boardSeed: r.hex(32), resolverBoard: newBoardKey(),
    steps: [],
  };
  const n = opts.steps ?? r.int(8, 40);
  for (let i = 0; i < n; i++) run.steps.push(genStep(r, run, i));
  return run;
}

// ---------------------------------------------------------------- running one trace

export async function runTrace(run, { verbose = false } = {}) {
  const W = await world();
  const { evm, A, usdc, escrow, pub } = W;
  await evm.provider.request({ method: "evm_revert", params: [W.snap] });
  W.snap = await evm.provider.request({ method: "evm_snapshot", params: [] });
  await evmTimeTo(evm, (await latestTs(evm)) + 10);
  const log = verbose ? (...a) => console.log(`  [${run.seed}]`, ...a) : () => {};

  const token = run.token === "usdc" ? usdc.address : NATIVE;
  const otherToken = run.token === "usdc" ? NATIVE : usdc.address;
  const tokenAmount = run.token === "usdc" ? 25_000_000n : 10n ** 16n;
  const rootAmount = 100n * 10n ** 18n;
  const hashLock = sha256hex(run.secret);
  const R = rng(run.seed ^ 0x5bd1e995); // execution-time randomness (ids), deterministic per run

  // ---- chains and relays
  const ice = new IceChain({ height: 20_000, lag: 3 });
  ice.snapshot();
  const relays = Array.from({ length: run.nRelays }, (_, k) => new Relay(`r${k}-${run.seed}`, ice, { chainId: ICE_CHAIN_ID, genesisHash: GENESIS }));
  relays.forEach(registerRelay);
  const apis = relays.map((x) => new IceRootApi(x.url, { expect: { chainId: ICE_CHAIN_ID, genesisHash: GENESIS, maxStaleSeconds: 600 }, timeoutMs: 2000 }));

  // ---- board
  const lockedMsgs = [];
  const pool = { subscribe: () => () => {}, publish: async () => ["fake"], query: async () => [...lockedMsgs] };

  // ---- record, as requestQuotes makes it
  const nowS = Math.floor(Date.now() / 1000);
  const request = {
    side: run.side, rootAmount: String(rootAmount), userIce: USER_ICE, userEvm: A[USER], token, escrow: escrow.address, evmChainId: 31337, iceGenesis: GENESIS,
    hashLock, expiresAt: nowS + 900, id: run.reqId, pubkey: boardPublicKey(run.boardSeed),
  };
  const quote = {
    requestId: request.id, side: run.side, resolverEvm: A[RESOLVER], resolverIce: RESOLVER_ICE, userEvm: A[USER], userIce: USER_ICE, evmChainId: 31337,
    escrow: escrow.address, token, rootAmount: request.rootAmount, tokenAmount: String(tokenAmount), hashLock, validUntil: nowS + 600, sig: "0x",
    id: run.quoteId, pubkey: boardPublicKey(run.resolverBoard), risk: null,
  };
  let rec = {
    v: 1, id: request.id, side: run.side, createdAt: nowS, state: "quoted", secret: run.secret, boardSecret: run.boardSeed, request, quotes: [quote], problems: [], quote: null,
    userLock: null, resolverLock: null, claimTx: null, refundTx: null, notes: [],
  };
  const cfg = { ice: { genesisHash: GENESIS, hrp: "tice", minRelays: 1, maxTipSpread: 30 }, evm: { chainId: 31337, escrow: escrow.address, fromBlock: 0, minConfirmations: run.minConf } };
  const m = createMarket(cfg, { pool, evmPub: pub, ice: apis[0], iceAll: apis });

  // ---- what happened, for the invariants
  const H = {
    leakedAt: null, leakStep: null, claimCalls: [], refundCalls: [], rlocks: [], userLock: null, violations: [], throws: [], stepsRun: 0,
    userEvmBefore: null, pendingManualClaim: false, chances: 0,
  };
  const violate = (kind, step, detail, tags = {}) => {
    if (H.violations.some((v) => v.kind === kind)) return; // the first occurrence of each kind per run
    // after a step where every relay told the same lie, the record may rest on that lie: whatever
    // follows in the run is outside the trust model too
    if (H.colluded && tags.relays !== "all-collude") tags = { ...tags, relays: "all-collude", after: tags.relays ?? "-" };
    H.violations.push({ kind, step, detail, ...tags });
    log("VIOLATION", kind, detail);
  };

  // ---- the user's wallets, instrumented
  let stepFlags = {};
  let curStep = -1;
  const userWallet = evm.wallet(USER);
  const leak = async (where, lockId) => {
    if (H.leakedAt != null) return;
    // The secret leaves the device now: the lock it opens must be safe on the HONEST chains.
    const why = run.side === "sell" ? await sellRevealUnsafe(lockId) : buyRevealUnsafe(lockId);
    H.leakedAt = Math.floor(Date.now() / 1000);
    H.leakStep = curStep;
    H.leakLock = lockId;
    H.leakTag = stepRelayTag();
    if (why) violate("reveal-unsafe", curStep, `${where}: ${why}`, { relays: stepRelayTag() });
  };
  const evmWallet = {
    async writeContract(p) {
      if (p.functionName === "claim") {
        await leak("evm claim", strip0x(p.args[0]));
        H.claimCalls.push({ t: Math.floor(Date.now() / 1000), step: curStep });
        if (stepFlags.frontrun) await advClaimEvm(p.args[0]);
      }
      if (p.functionName === "refund") H.refundCalls.push({ t: Math.floor(Date.now() / 1000), step: curStep });
      if (stepFlags.evmDrop && p.functionName !== "lock") return `0x${R.hex(32)}`; // broadcast, then dropped
      return userWallet.writeContract(p);
    },
  };
  const evmAct = () => ({ pub, wallet: evmWallet, account: jsonRpcAccount(A[USER]), ...(stepFlags.checkPub ? { checkPub: pub } : {}) });
  const iceSigner = {
    address: USER_ICE, manual: false,
    lock: async ({ recipient, amount, hashLock: h, expiryHeight }) => ice.addLock({ id: R.hex(32), sender: USER_ICE, recipient, amount, hashLock: h, expiryHeight }),
    claim: async ({ lockId, secret }) => {
      if (stepFlags.iceThrow === "before") {
        H.claimCalls.push({ t: Math.floor(Date.now() / 1000), step: curStep, refused: true }); // an attempt: the user's fee balance, not the client
        throw new Error("claim fee not covered");
      }
      await leak("ice claim", lockId);
      H.claimCalls.push({ t: Math.floor(Date.now() / 1000), step: curStep });
      if (!stepFlags.iceDrop) ice.claim(lockId, secret);
      // like keySigner: a refusal after the bytes reached a relay is marked as such
      if (stepFlags.iceThrow === "after") throw Object.assign(new Error("no relay admitted the transaction"), { secretSent: true });
      return R.hex(32);
    },
    refund: async ({ lockId }) => {
      H.refundCalls.push({ t: Math.floor(Date.now() / 1000), step: curStep });
      if (stepFlags.iceThrow === "after") throw new Error("no relay admitted the transaction");
      if (!stepFlags.iceDrop) {
        const why = ice.refund(lockId, USER_ICE);
        if (why) throw new Error(`refund refused: ${why}`);
      }
      return R.hex(32);
    },
  };
  const manualSigner = { address: USER_ICE, manual: true, lock: async () => null, claim: null, refund: null };

  // ---- honest-state checks at the moment the secret leaves
  async function sellRevealUnsafe(lockId) {
    const l = await readEvmLock(evm.pub, escrow.address, with0x(lockId)).catch(() => null);
    if (!l || l.state !== 1) return "the token lock is not open";
    if (l.sender.toLowerCase() !== A[RESOLVER].toLowerCase()) return "not from the resolver";
    if (l.recipient.toLowerCase() !== A[USER].toLowerCase()) return "not for the user";
    if (l.token.toLowerCase() !== token.toLowerCase()) return "wrong token";
    if (strip0x(l.hashLock) !== hashLock) return "wrong hash lock";
    if (BigInt(l.amount) < tokenAmount) return "less than quoted";
    const now = await chainNow(evm);
    if (l.expiry - now < T.revealMarginSeconds - 2) return `only ${l.expiry - now}s left`;
    return null;
  }
  function buyRevealUnsafe(lockId) {
    const l = ice.get(lockId);
    if (!l || l.kind !== "htlc" || l.state !== "open") return "the ROOT lock is not open";
    if (l.currency.metadata.asset_id !== ROOT_ASSET_ID) return "not ROOT";
    if (l.sender !== RESOLVER_ICE) return "not from the resolver";
    if (l.recipient !== USER_ICE) return "not for the user";
    if (BigInt(l.amount) !== rootAmount) return "wrong amount";
    if (l.hash_lock !== hashLock) return "wrong hash lock";
    if (l.created.height > ice.finalized) return `not final (created ${l.created.height}, finalized ${ice.finalized})`;
    if (l.expiry_height - ice.height < T.finalityMarginBlocks) return `only ${l.expiry_height - ice.height} blocks left (tip ${ice.height})`;
    return null;
  }

  // ---- the adversary's moves
  async function advLockEvm(variant, expOff) {
    const now = await chainNow(evm);
    let tk = token, to = A[USER], amt = tokenAmount, h = hashLock, exp = now + T.evmShortSeconds, from = RESOLVER;
    if (variant === "amount") amt -= 1n;
    if (variant === "amountMore") amt += 1n;
    if (variant === "token") tk = otherToken;
    if (variant === "recipient") to = A[STRANGER];
    if (variant === "hash") h = R.hex(32);
    if (variant === "sender") from = STRANGER;
    if (variant === "expShort") exp = now + 30 * 60 + 30 + Math.abs(expOff) * 4;
    if (variant === "expEdge") exp = now + T.revealMarginSeconds + Math.trunc(expOff / 20);
    if (variant === "expLong") exp = now + 7 * 24 * 3600 - 60;
    if (exp < now + 30 * 60 + 5) exp = now + 30 * 60 + 5;
    if (tk === otherToken && run.token === "usdc") amt = 10n ** 16n;
    if (tk === otherToken && run.token === "native") amt = 25_000_000n;
    try {
      const hash = await evm.wallet(from).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "lock", args: [tk, to, amt, with0x(h), BigInt(exp)], ...(tk === NATIVE ? { value: amt } : {}) });
      const rc = await evm.pub.waitForTransactionReceipt({ hash });
      const ev = rc.logs.find((x) => x.address.toLowerCase() === escrow.address.toLowerCase());
      const id = strip0x(ev.topics[1]);
      H.rlocks.push({ id, variant, good: variant === "honest" || variant === "amountMore" || variant === "expLong" });
      log("resolver EVM lock", variant, id.slice(0, 8));
    } catch (e) {
      log("resolver EVM lock failed", variant, e.shortMessage ?? e.message);
    }
  }
  function advLockIce(variant, expOff) {
    const id = R.hex(32);
    let sender = RESOLVER_ICE, recipient = USER_ICE, amount = rootAmount, h = hashLock, exp = ice.height + T.iceShortBlocks, asset = ROOT_ASSET_ID, kind = "htlc", created = ice.height;
    if (variant === "amount") amount -= 1n;
    if (variant === "amountMore") amount += 1n;
    if (variant === "sender") sender = STRANGER_ICE;
    if (variant === "recipient") recipient = STRANGER_ICE;
    if (variant === "asset") asset = "ab".repeat(32);
    if (variant === "kind") kind = "timelock";
    if (variant === "hash") h = R.hex(32);
    if (variant === "expShort") exp = ice.height + T.finalityMarginBlocks + Math.trunc(expOff / 40);
    if (variant === "expEdge") exp = ice.height + ice.lag + T.finalityMarginBlocks + Math.trunc(expOff / 60);
    if (variant === "expGone") exp = ice.height + 1;
    ice.addLock({ id, sender, recipient, amount, hashLock: h, expiryHeight: exp, createdHeight: created, assetId: asset, kind });
    H.rlocks.push({ id, variant, good: variant === "honest" });
    log("resolver ROOT lock", variant, id.slice(0, 8), "exp", exp, "tip", ice.height);
  }
  async function advClaimEvm(lockIdHex) {
    // anyone may claim an escrow lock with the secret: it pays the recipient
    try {
      const hash = await evm.wallet(STRANGER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "claim", args: [with0x(strip0x(lockIdHex)), with0x(run.secret)] });
      await evm.pub.waitForTransactionReceipt({ hash });
    } catch { /* not claimable */ }
  }
  /** The resolver takes what the chains let it take: the user's lock once the secret is public,
   *  and its own expired locks back. */
  async function greedy() {
    if (H.leakedAt != null && rec.userLock) {
      if (run.side === "sell") {
        if (ice.claim(rec.userLock, run.secret) === null) log("resolver claimed the user's ROOT");
      } else {
        const l = await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock)).catch(() => null);
        if (l?.state === 1 && (await chainNow(evm)) < l.expiry) {
          try {
            const hash = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "claim", args: [with0x(rec.userLock), with0x(run.secret)] });
            await evm.pub.waitForTransactionReceipt({ hash });
            log("resolver claimed the user's tokens");
          } catch { /* too late */ }
        }
      }
    }
    for (const x of H.rlocks) {
      if (run.side === "sell") {
        const l = await readEvmLock(evm.pub, escrow.address, with0x(x.id)).catch(() => null);
        if (l?.state === 1 && (await chainNow(evm)) >= l.expiry) {
          try {
            const hash = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "refund", args: [with0x(x.id)] });
            await evm.pub.waitForTransactionReceipt({ hash });
          } catch { /* not yet */ }
        }
      } else ice.refund(x.id, null);
    }
  }

  // ---- the honest truth about the user
  async function truth() {
    const t = { paid: false, ownTaken: false, ownRefunded: false, ownRefundable: false, ownOpen: false };
    if (run.side === "sell") {
      let got = 0n;
      for (const x of H.rlocks) {
        const l = await readEvmLock(evm.pub, escrow.address, with0x(x.id)).catch(() => null);
        if (l?.state === 2 && l.recipient.toLowerCase() === A[USER].toLowerCase() && l.token.toLowerCase() === token.toLowerCase() && strip0x(l.hashLock) === hashLock) got += BigInt(l.amount);
      }
      t.paid = got >= tokenAmount;
      const u = rec.userLock ? ice.get(rec.userLock) : H.userLock ? ice.get(H.userLock) : null;
      t.ownTaken = u?.state === "claimed";
      t.ownRefunded = u?.state === "refunded";
      t.ownOpen = u?.state === "open";
      t.ownRefundable = u?.state === "open" && ice.finalized >= u.expiry_height;
    } else {
      let got = 0n, final = true;
      for (const x of H.rlocks) {
        const l = ice.get(x.id);
        if (l?.state === "claimed" && l.recipient === USER_ICE && l.currency.metadata.asset_id === ROOT_ASSET_ID && l.hash_lock === hashLock && l.kind === "htlc") {
          got += BigInt(l.amount);
          if (l.closed.height > ice.finalized) final = false;
        }
      }
      t.paid = got >= rootAmount;
      t.paidFinal = t.paid && final;
      const u = rec.userLock ? await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock)).catch(() => null) : null;
      t.ownTaken = u?.state === 2;
      t.ownRefunded = u?.state === 3;
      t.ownOpen = u?.state === 1;
      t.ownRefundable = u?.state === 1 && (await chainNow(evm)) >= u.expiry;
    }
    return t;
  }

  // ---- the counterparty lock the user should be claiming (the pinned one if any, else a good one)
  async function claimable() {
    // only locks with the quoted terms: a wrong one must never be claimed
    const good = new Set(H.rlocks.filter((x) => x.good).map((x) => x.id));
    // once the secret is out, the lock it was revealed for is the one to land a claim on
    const ids = (H.leakLock ? [H.leakLock] : [rec.resolverLock, ...good]).filter((id) => id && good.has(id));
    for (const id of ids) {
      if (run.side === "sell") {
        const l = await readEvmLock(evm.pub, escrow.address, with0x(id)).catch(() => null);
        if (l?.state === 1 && l.recipient.toLowerCase() === A[USER].toLowerCase() && strip0x(l.hashLock) === hashLock && l.expiry - (await chainNow(evm)) > 90) return { id, left: l.expiry - (await chainNow(evm)) };
      } else {
        const l = ice.get(id);
        if (l?.state === "open" && l.recipient === USER_ICE && l.hash_lock === hashLock && l.expiry_height - ice.height > 3 && ice.finalized < l.expiry_height) return { id, left: l.expiry_height - ice.height };
      }
    }
    return null;
  }

  let stepRelays = [];
  const stepRelayTag = () => {
    const k = stepRelays.map((b) => b.kind);
    if (k.every((x) => x === "honest")) return "honest";
    const same = stepRelays.every((b) => JSON.stringify(b) === JSON.stringify(stepRelays[0]));
    if (same && k[0] === "lie") return "all-collude";
    if (same && k[0] === "stale") return stepRelays[0].freshTs ? "all-collude" : "all-stale"; // a fresh timestamp on an old tip is a lie
    return "some-faulty";
  };

  // ---- the first lock
  const signerFor = (manual) => (manual ? manualSigner : iceSigner);
  try {
    if (run.side === "sell") await takeQuote(m, rec, quote, { iceSigner: run.manualSell ? manualSigner : iceSigner });
    else await takeQuote(m, rec, quote, { evm: { pub, wallet: userWallet, account: jsonRpcAccount(A[USER]) } });
  } catch (e) {
    violate("takeQuote-throw", -1, e.message);
    return finish();
  }
  if (rec.userLock) H.userLock = rec.userLock;
  let persisted = JSON.stringify(rec);

  // ---- the steps
  for (const s of run.steps) {
    curStep = s.i;
    H.stepsRun++;
    stepFlags = s;
    // 1. time
    const before = await latestTs(evm);
    let target = before + (s.time.dt ?? 0);
    let dh = null;
    if (s.time.boundary) {
      const b = s.time.boundary, off = s.time.off;
      const rl = H.rlocks.length ? H.rlocks[H.rlocks.length - 1].id : null;
      if (run.side === "sell") {
        const l = rl ? await readEvmLock(evm.pub, escrow.address, with0x(rl)).catch(() => null) : null;
        const u = rec.userLock ? ice.get(rec.userLock) : null;
        if (b === "rlockReveal" && l) target = l.expiry - T.revealMarginSeconds + off - 1;
        if (b === "rlockResend" && l) target = l.expiry - 60 + off - 1;
        if (b === "rlockExpiry" && l) target = l.expiry + off - 1;
        if (b === "ulockExpiryFinal" && u) dh = u.expiry_height + ice.lag + off - ice.height;
        if (b === "ulockExpiry" && u) dh = u.expiry_height + off - ice.height;
      } else {
        const l = rl ? ice.get(rl) : null;
        const u = rec.userLock ? await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock)).catch(() => null) : null;
        if (b === "rlockMargin" && l) dh = l.expiry_height - T.finalityMarginBlocks + off - ice.height;
        if (b === "rlockExpiry" && l) dh = l.expiry_height + off - ice.height;
        if (b === "rlockExpiryFinal" && l) dh = l.expiry_height + ice.lag + off - ice.height;
        if (b === "ulockExpiry" && u) target = u.expiry + off - 1;
      }
    }
    if (dh != null && dh < 0) dh = 0;
    if (dh != null) target = Math.max(target, before + dh * T.blockSeconds);
    await evmTimeTo(evm, target);
    const slots = Math.max(0, Math.floor((target - before) / T.blockSeconds));
    ice.height += dh ?? Math.floor(slots * s.blockRate);
    if (s.lag != null) ice.lag = s.lag;
    ice.snapshot();

    // 2. the resolver and the environment
    for (const a of s.adv) {
      if (a.a === "rlock") run.side === "sell" ? await advLockEvm(a.variant, a.expOff) : advLockIce(a.variant, a.expOff);
      if (a.a === "userLockManual" && !H.userLock && run.side === "sell") {
        H.userLock = ice.addLock({ id: R.hex(32), sender: USER_ICE, recipient: RESOLVER_ICE, amount: rootAmount, hashLock, expiryHeight: rec.iceExpiryHeight });
      }
      if (a.a === "locked") {
        const ids = { last: H.rlocks.at(-1)?.id, first: H.rlocks[0]?.id, random: R.hex(32), user: rec.userLock ?? H.userLock };
        const lockId = ids[a.ref] ?? R.hex(32);
        if (a.signer === "resolver") lockedMsgs.push(makeLocked(run.resolverBoard, { request, quote, lockId }));
        else if (a.signer === "other") lockedMsgs.push(makeLocked(newBoardKey(), { request, quote, lockId }));
        else lockedMsgs.push(signEvent(run.resolverBoard, { kind: 8174, tags: [["e", request.id]], content: R.pick(["{", "null", '{"v":1,"requestId":7}', JSON.stringify({ v: 1, requestId: request.id, quoteId: quote.id, lockId: 42 })]) }));
      }
    }
    if (s.greedy) await greedy();

    // 3. relays
    stepRelays = s.relays.map((b) => {
      if (b.kind !== "lie" || b.target !== "lock") return b;
      const lockId = b.lockRef === "user" ? (rec.userLock ?? H.userLock) : b.lockRef === "resolver" ? (rec.resolverLock ?? H.rlocks.at(-1)?.id) : null;
      return { ...b, lockId: lockId ?? null };
    });
    relays.forEach((x, k) => (x.behaviour = stepRelays[k]));

    if (stepRelayTag() === "all-collude") H.colluded = true;
    // 4. the user: maybe a reload, then advance
    if (s.reload) rec = JSON.parse(persisted);
    const pre = await truth();
    const preClaimable = await claimable();
    const claimsBefore = H.claimCalls.length, refundsBefore = H.refundCalls.length;
    const lastClaim = H.claimCalls.at(-1)?.t ?? null;
    const nowPre = Math.floor(Date.now() / 1000);
    const act = {};
    if (s.act === "full" || s.act === "evm") act.evm = evmAct();
    if (s.act === "full" || s.act === "ice") act.iceSigner = signerFor(s.manualIce);
    act.persist = (r) => { persisted = JSON.stringify(r); }; // the web app saves through this hook
    let threw = null;
    try {
      await advance(m, rec, act);
      persisted = JSON.stringify(rec); // the web app stores the record only when advance returns
    } catch (e) {
      threw = e;
      H.throws.push({ step: s.i, msg: e.shortMessage ?? e.message, relays: stepRelayTag(), where: siteOf(e) });
    }
    relays.forEach((x) => (x.behaviour = { kind: "honest" }));
    // a manual IceRoot claim: the user types the secret the page shows into the desktop wallet
    if (!threw && run.side === "buy" && rec.state === "ready_to_claim" && !act.iceSigner?.claim && rec.resolverLock && act.iceSigner) {
      await leak("manual ice claim", rec.resolverLock);
      H.claimCalls.push({ t: Math.floor(Date.now() / 1000), step: s.i });
      if (!s.iceDrop) ice.claim(rec.resolverLock, run.secret);
    }
    // a manual refund in the desktop wallet when the page asks for it
    if (run.side === "sell" && rec.state === "refund_due" && s.manualIce && act.iceSigner) {
      H.refundCalls.push({ t: Math.floor(Date.now() / 1000), step: s.i });
      if (!s.iceDrop) ice.refund(rec.userLock, USER_ICE);
    }
    await greedy();

    // 5. invariants
    const post = await truth();
    const tag = stepRelayTag();
    const said = rec.state;
    if (run.side === "sell") {
      if ((said === "completed" || said === "claimed") && !post.paid) violate("false-paid", s.i, `state ${said}, user not paid`, { relays: tag });
    } else {
      if (said === "completed" && !post.paidFinal) violate("false-paid", s.i, `state completed, ROOT not claimed in a final block`, { relays: tag });
      if (said === "claimed" && !post.paid) violate("false-paid", s.i, `state claimed, ROOT not claimed`, { relays: tag });
    }
    if (said === "refunded" && !post.ownRefunded) violate("false-refunded", s.i, "state refunded, the user's lock is not refunded", { relays: tag });

    // refund liveness: due, the user asked to act with the right signer, it must be sent
    const canRefund = run.side === "sell" ? act.iceSigner?.refund : act.evm;
    const claimingInstead = (["ready_to_claim", "claiming", "claimed", "completed"].includes(said) && !threw) || H.claimCalls.length > claimsBefore;
    if (pre.ownRefundable && canRefund && H.refundCalls.length === refundsBefore && !post.ownRefunded && !claimingInstead) {
      const why = threw ? `advance threw: ${threw.shortMessage ?? threw.message}` : `state ${said}: ${rec.next}`;
      const kind = rec.refundTx ? "refund-not-resent" : run.side === "buy" || tag === "honest" ? "refund-blocked" : "refund-blocked-by-relay";
      violate(kind, s.i, why, { relays: tag });
    }
    // with the desktop wallet the page must at least ask for the refund
    if (run.side === "sell" && s.manualIce && act.iceSigner && pre.ownRefundable && !["refund_due", "refunding", "refunded"].includes(said) && !claimingInstead) {
      violate(tag === "honest" ? "refund-not-offered" : "refund-not-offered-by-relay", s.i, threw ? `advance threw: ${threw.message}` : `state ${said}: ${rec.next}`, { relays: tag });
    }
    // claim liveness once the secret is out: a claim is sent again while it can still land
    const canClaim = run.side === "sell" ? act.evm : act.iceSigner?.claim;
    const chance = H.leakedAt != null && !pre.paid && preClaimable && canClaim && (lastClaim == null || nowPre - lastClaim > 125);
    if (chance) H.chances++;
    if (chance && H.claimCalls.length === claimsBefore && !post.paid) {
      const why = threw ? `advance threw: ${threw.shortMessage ?? threw.message}` : `state ${said}: ${rec.next}`;
      const kind = tag === "honest" ? "resend-missing" : "resend-blocked-by-relay";
      violate(kind, s.i, `${preClaimable.left}${run.side === "sell" ? "s" : " blocks"} left; ${why}`, { relays: tag, secretOut: !!rec.secretOut });
    }
    if (threw && tag !== "honest" && !/Timed out while waiting|receipt/i.test(threw.message)) violate("throw-escapes", s.i, `${threw.message.slice(0, 140)} @ ${H.throws.at(-1).where}`, { relays: tag });
  }

  // ---- drain: honest relays, a user who acts on every call, time in small steps
  curStep = "drain";
  stepFlags = { checkPub: false };
  stepRelays = relays.map(() => ({ kind: "honest" }));
  for (let k = 0; k < 40; k++) {
    try {
      await advance(m, rec, { evm: evmAct(), iceSigner: signerFor(run.manualIce), persist: (r) => { persisted = JSON.stringify(r); } });
    } catch (e) {
      H.throws.push({ step: "drain", msg: e.message, relays: "honest", where: siteOf(e) });
    }
    if (run.side === "buy" && rec.state === "ready_to_claim" && run.manualIce && rec.resolverLock) {
      await leak("manual ice claim (drain)", rec.resolverLock);
      ice.claim(rec.resolverLock, run.secret);
    }
    if (run.side === "sell" && rec.state === "refund_due" && run.manualIce) ice.refund(rec.userLock, USER_ICE);
    await greedy();
    if (["completed", "refunded"].includes(rec.state)) break;
    const t = await truth();
    const c = await claimable();
    // next interesting moment: soon while something is in flight, else the user's own refund
    let dt = 150;
    if (!(H.leakedAt != null && c && !t.paid)) {
      if (run.side === "sell") {
        const u = rec.userLock ? ice.get(rec.userLock) : null;
        const need = u ? Math.max(1, u.expiry_height + ice.lag - ice.height + 1) : 50;
        dt = Math.min(need * T.blockSeconds, 3 * 3600);
      } else {
        const u = rec.userLock ? await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock)).catch(() => null) : null;
        dt = u ? Math.min(Math.max(30, u.expiry - (await latestTs(evm)) + 5), 3 * 3600) : 600;
      }
    }
    const b = await latestTs(evm);
    await evmTimeTo(evm, b + dt);
    ice.height += Math.floor(dt / T.blockSeconds);
    ice.lag = 3;
    ice.snapshot();
  }
  const end = await truth();
  // A loss is a fault of the client only if a local liveness check failed before it (a claim that
  // should have been sent again and was not). Otherwise the claims were sent and dropped, or the
  // user was away while the lock could still be claimed: network adversity, counted apart.
  const faulted = H.violations.some((v) => /^resend-|^throw-escapes/.test(v.kind));
  if (end.ownTaken && !end.paid) violate(faulted ? "loss" : H.chances ? "loss-dropped-claims" : "loss-user-away", "end", `the user's lock was taken and the user was not paid (final state ${rec.state}: ${rec.next})`, { leakStep: H.leakStep, relays: H.leakTag });
  if (!end.ownTaken && !end.ownRefunded && end.ownOpen && !end.paid) violate("refund-unreachable", "end", `the user's lock is still open after the drain (state ${rec.state}: ${rec.next})`);
  return finish();

  function finish() {
    return { seed: run.seed, side: run.side, steps: H.stepsRun, violations: H.violations, throws: H.throws, leaked: H.leakedAt != null, finalState: rec.state };
  }
}

const siteOf = (e) => {
  const lines = (e.stack ?? "").split("\n");
  const f = lines.find((l) => /src\/client\//.test(l)) ?? lines.find((l) => /src\//.test(l)) ?? "";
  return f.trim().replace(/^at /, "").replace(/file:\/\/\S*?\/(src\/)/, "$1");
};

// ---------------------------------------------------------------- shrinking

/** Deletes steps (halves, then one at a time) while the run still shows a violation of `kind`. */
export async function shrink(run, kind, { maxTries = 60 } = {}) {
  const has = async (r) => (await runTrace(r)).violations.some((v) => v.kind === kind);
  let cur = run;
  let tries = 0;
  let chunk = Math.max(1, Math.floor(cur.steps.length / 2));
  while (chunk >= 1 && tries < maxTries) {
    let progressed = false;
    for (let at = 0; at < cur.steps.length && tries < maxTries; ) {
      const cand = { ...cur, steps: [...cur.steps.slice(0, at), ...cur.steps.slice(at + chunk)].map((s, i) => ({ ...s, i })) };
      tries++;
      if (cand.steps.length && (await has(cand))) {
        cur = cand;
        progressed = true;
      } else at += chunk;
    }
    if (!progressed) chunk = Math.floor(chunk / 2);
  }
  return cur;
}
