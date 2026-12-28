// A resolver: a liquidity provider's bot that fills swaps from its own inventory. It announces itself
// in the board's registry, answers requests with firm signed quotes, locks its side only after the
// user's lock passes every check on chain, and claims the user's lock as soon as the user's claim
// reveals the secret. A lock it made that times out, it takes back.
//
// Usage: node src/resolver/bot.mjs <config.json>
// Secrets come from the environment or from files only: RESOLVER_EVM_KEY (0x...) or RESOLVER_EVM_KEY_FILE, and RESOLVER_ICE_SEED (64 hex)
// or RESOLVER_ICE_PHRASE. The board key is derived from the EVM key unless RESOLVER_BOARD_KEY is set.
// The bot writes what it does to its state file before it does it, so a restart never locks twice.
import { readFileSync, existsSync, writeFileSync, renameSync, statSync, openSync, closeSync, fsyncSync, linkSync, unlinkSync, writeSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { keccak256, sha256, toBytes } from "viem";
import { makeRiskChecker, parseRiskList, riskIndex } from "../risk.mjs";
import { ESCROW_ABI, claimBlock, refundBlock, confirmationsOf, isNative, tokenBalance, evmClaim, evmClients, evmChainNow, evmNow, evmRefund, lockBlock, lockIdOf, readEvmLock, revealedSecret, ensureAllowance } from "../evm.mjs";
import { IceRootApi, readLockAgreed, readLockAny, statusAgreed, statusAny, submitAll } from "../iceroot/api.mjs";
import { loadCore } from "../iceroot/core.mjs";
import { DEFAULT_TIMING, iceClaimDeadline, orderOf, quoteAmount, resolverChecksUserEvmLock, resolverChecksUserIceLock, strip0x, with0x, sameEvm } from "../protocol.mjs";
import { RelayPool, boardPublicKey, powBits } from "../board/nostr.mjs";
import { KIND, REQUEST_POW_BITS, makeAnnounce, makeLocked, makeQuote, marketTag, readRequest, readTake } from "../board/events.mjs";

// Text from relays, nodes and HTTP sources reaches the log through error messages: one line each,
// no control characters, bounded.
const clean = (x) => String(x).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, 500);
const log = (...a) => console.log(new Date().toISOString(), "[resolver]", ...a.map(clean));
const nowS = () => Math.floor(Date.now() / 1000);
const min = (a, b) => (a < b ? a : b);
// Written into the state file's lock next to the PID: a lock that names this PID but another token
// was left by an earlier process that had the same PID (a container restarts its entry point with
// the same PID every time), not by this one.
const PROCESS_TOKEN = randomBytes(12).toString("hex");

/**
 * Refuses values that make the resolver unsafe, before anything is started. Each check names the
 * setting. `config.unsafeOk: ["name", ...]` lets an operator keep one on purpose, on test networks.
 */
export function checkConfig(config, timing) {
  const bad = [];
  const ok = new Set(config.unsafeOk ?? []);
  const mainnet = Number(config.evm?.chainId) === 1;
  const norm = (u) => {
    const x = new URL(u);
    const host = x.hostname.toLowerCase();
    const h = ["localhost", "[::1]", "::1"].includes(host) || host.endsWith(".localhost") ? "127.0.0.1" : host; // one machine, one relay
    return `${x.protocol}//${h}:${x.port || (x.protocol === "https:" ? 443 : 80)}${x.pathname.replace(/\/+$/, "")}`;
  };
  const relays = new Set((config.ice?.relays ?? []).map(norm));
  const minRelays = config.ice?.minRelays ?? (mainnet ? 2 : 1);
  if (relays.size < minRelays) bad.push(`ice.relays: ${relays.size} distinct relay(s), ${minRelays} needed (ice.minRelays)`);
  if (relays.size !== (config.ice?.relays ?? []).length) bad.push("ice.relays: the same relay is listed more than once (spelled differently)");
  const stale = config.ice?.maxStaleSeconds ?? 120;
  if (!(Number.isFinite(stale) && stale >= 10 && stale <= 600)) bad.push("ice.maxStaleSeconds: between 10 and 600 (a larger value eats the safety margins)");
  if (config.ice?.maxFee != null && !(BigInt(config.ice.maxFee) > 0n && BigInt(config.ice.maxFee) <= 100n * 10n ** 18n)) bad.push("ice.maxFee: must be above 0 and at most 100 ROOT");
  if ((config.evm?.minConfirmations ?? 12) < (mainnet ? 12 : 1)) bad.push(`evm.minConfirmations: at least ${mainnet ? 12 : 1}`);
  if (timing.safetySeconds < DEFAULT_TIMING.safetySeconds) bad.push(`timing.safetySeconds: at least ${DEFAULT_TIMING.safetySeconds}`);
  if (timing.revealMarginSeconds < DEFAULT_TIMING.revealMarginSeconds) bad.push(`timing.revealMarginSeconds: at least ${DEFAULT_TIMING.revealMarginSeconds}`);
  if (config.risk?.failClosed === false) bad.push("risk.failClosed: false lets unchecked addresses through when a source is down");
  for (const k of ["explorer", "api"]) {
    const name = config.risk?.[k]?.envKey;
    if (name && /^RESOLVER_|KEY$|SEED|PHRASE|SECRET/i.test(name) && !/^[A-Z0-9_]*API_KEY$/.test(name)) bad.push(`risk.${k}.envKey: ${name} looks like a signing secret; it would be sent to ${config.risk[k].url}`);
    if (name && /^RESOLVER_/.test(name)) bad.push(`risk.${k}.envKey: never a RESOLVER_ variable`);
  }
  if (!/^https?:/.test(config.evm?.rpcUrl ?? "")) bad.push("evm.rpcUrl");
  if ((config.evm?.fromBlock ?? 0) === 0 && mainnet) bad.push("evm.fromBlock: set it to the escrow's deployment block");
  const left = bad.filter((b) => !ok.has(b.split(":")[0]));
  if (left.length) throw new Error(`unsafe configuration:\n  ${left.join("\n  ")}`);
}

export async function startResolver(config, env = process.env) {
  // A start that fails after taking the state-file lock gives it back, so the next start can run.
  const held = {};
  try {
    return await startResolverLocked(config, env, held);
  } catch (err) {
    if (!held.started) held.release?.();
    throw err;
  }
}

async function startResolverLocked(config, env, held) {
  // maxStaleSeconds is carried into timing so the safety margin (protocol.mjs) subtracts exactly the
  // staleness the status check accepts (config.ice.maxStaleSeconds), not a hardcoded 120 s.
  const timing = { maxStaleSeconds: config.ice?.maxStaleSeconds ?? 120, ...DEFAULT_TIMING, ...(config.timing ?? {}) };
  if (config.timing?.maxStaleSeconds == null) timing.maxStaleSeconds = config.ice?.maxStaleSeconds ?? 120;
  checkConfig(config, timing);
  // Every IceRoot relay is asked, and they must agree (see readLockAgreed and statusAgreed): one
  // relay that lags or lies cannot decide when a lock is final, how much time is left, or the fee.
  const networkInfo = JSON.parse(readFileSync(config.ice.network, "utf8"));
  const expect = { chainId: config.ice.chainId, genesisHash: config.ice.genesisHash, maxStaleSeconds: config.ice.maxStaleSeconds ?? 120, epoch: networkInfo.epoch, blockSeconds: timing.blockSeconds };
  // The same relay listed twice is asked once: agreement between a relay and itself proves nothing.
  const apis = [...new Set(config.ice.relays)].map((u) => new IceRootApi(u, { expect }));
  const ice = apis[0];
  const iceStatus = () => statusAgreed(apis, { maxSpread: config.ice.maxTipSpread ?? 30 });
  const iceLock = (id) => readLockAgreed(apis, id); // before locking: every relay must agree
  const iceLockAny = (id) => readLockAny(apis, id); // for claims and refunds: any relay that answers
  const iceSubmit = (bytes) => submitAll(apis, bytes);
  // Claims and refunds are guarded by the chain itself: build them from the first relay that
  // answers, not from apis[0] alone, so one relay down never stops the resolver taking its own.
  const firstOk = async (fn) => {
    let last;
    for (const a of apis) {
      try {
        return await fn(a);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  };
  // Claims and refunds are guarded by the chain and idempotent (one lock closes once): sign one per
  // context that a relay answers (its own account nonce and fee schedule) and submit every one. A
  // relay that reports a wrong nonce or fees below the floor then costs one refused copy, never the
  // claim: the copy built from an honest relay's answer is valid. (A lowest or highest nonce over all
  // relays lets one relay choose: IceRoot takes only nonce = current + 1.)
  const claimContexts = async () => {
    const rs = await Promise.allSettled(apis.map(async (a) => ({ acc: await a.account(iceKey.address), ctx: await a.buildContext() })));
    const ok = rs.filter((r) => r.status === "fulfilled").map((r) => r.value);
    if (!ok.length) throw new Error("no IceRoot relay answered for the account");
    const seen = new Set();
    return ok.filter(({ acc, ctx }) => {
      const k = `${acc.nextNonce}|${JSON.stringify(ctx)}`;
      return !seen.has(k) && seen.add(k);
    });
  };
  /** Signs `build(nonce, ctx)` once per context; contexts whose fee is above the ceiling are skipped. */
  const signEach = async (build) => {
    const out = [];
    let last;
    for (const { acc, ctx } of await claimContexts()) {
      try {
        out.push(build(acc.nextNonce, ctx));
      } catch (err) {
        if (!/FeeTooHigh|FeeUnknown/.test(err.code ?? err.message)) throw err;
        last = err;
      }
    }
    if (!out.length) throw last ?? new Error("no claim could be signed");
    return out;
  };
  const submitEach = async (signed) => {
    const rs = await Promise.allSettled(signed.map((x) => iceSubmit(x.bytes)));
    if (rs.every((r) => r.status === "rejected")) throw rs[0].reason;
  };
  // IceRoot writes go out one at a time, like Ethereum writes (evmSend): steps run several at once
  // and the IceRoot account has one nonce sequence, so two steps that read the next nonce together
  // sign two transactions with one nonce and IceRoot takes one. A claim or a refund is signed again
  // later; a ROOT lock is not (its id is journaled, and a lock is never signed twice), so a lock that
  // lost its nonce would never land. The nonce is read, signed and submitted inside one turn.
  const iceSend = (() => {
    let q = Promise.resolve();
    return (fn) => {
      const run = q.then(fn, fn);
      q = run.catch(() => {});
      return run;
    };
  })();
  /** Signs `build` once per relay context and submits every copy, in one IceRoot write turn. */
  const signAndSubmit = (build, before = () => {}) => iceSend(async () => {
    const signed = await signEach(build);
    before(signed);
    await submitEach(signed);
    return signed;
  });
  const core = await loadCore();
  if (config.ice.maxFee) core.maxFee = BigInt(config.ice.maxFee);
  const network = readFileSync(config.ice.network, "utf8");
  const hrp = JSON.parse(network).hrp;
  const chain = core.loadChain({ network, chainId: config.ice.chainId, genesisHash: config.ice.genesisHash, relays: config.ice.relays });
  // The seed may come from a file (RESOLVER_ICE_SEED_FILE, mode 600) rather than the environment,
  // which other processes of the same user, crash reporters and unit files can read.
  let seedText = env.RESOLVER_ICE_SEED;
  if (!seedText && env.RESOLVER_ICE_SEED_FILE) {
    if (statSync(env.RESOLVER_ICE_SEED_FILE).mode & 0o077) throw new Error("RESOLVER_ICE_SEED_FILE is readable by others: chmod 600 it");
    seedText = readFileSync(env.RESOLVER_ICE_SEED_FILE, "utf8").trim();
  }
  const iceKey = seedText ? core.keyFromSeed(chain, seedText) : core.keyFromPhrase(chain, env.RESOLVER_ICE_PHRASE ?? "");
  seedText = null;
  // The Ethereum key, likewise, may come from a file (RESOLVER_EVM_KEY_FILE, mode 600), which is how a
  // service on a server should keep it.
  let evmKey = env.RESOLVER_EVM_KEY;
  if (!evmKey && env.RESOLVER_EVM_KEY_FILE) {
    if (statSync(env.RESOLVER_EVM_KEY_FILE).mode & 0o077) throw new Error("RESOLVER_EVM_KEY_FILE is readable by others: chmod 600 it");
    evmKey = readFileSync(env.RESOLVER_EVM_KEY_FILE, "utf8").trim();
  }
  if (!evmKey) throw new Error("set RESOLVER_EVM_KEY or RESOLVER_EVM_KEY_FILE");
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(evmKey)) throw new Error("the Ethereum key must be 64 hex characters");
  evmKey = `0x${evmKey.replace(/^0x/, "")}`;
  const evm = evmClients({ chainId: config.evm.chainId, rpcUrl: config.evm.rpcUrl, privateKey: evmKey, logLookbackBlocks: config.evm.logLookbackBlocks ?? 0, logChunkBlocks: config.evm.logChunkBlocks ?? 0 });
  // Swaps are stepped several at a time, but the account has one nonce sequence: Ethereum writes go
  // out one at a time, so two steps never sign with the same nonce (one would be refused).
  const evmSend = (() => {
    let q = Promise.resolve();
    return (fn) => {
      const run = q.then(fn, fn);
      q = run.catch(() => {});
      return run;
    };
  })();
  const rawWrite = evm.wallet.writeContract.bind(evm.wallet);
  evm.wallet.writeContract = (args) => evmSend(() => rawWrite(args));
  const escrow = config.evm.escrow;
  const market = { iceGenesis: config.ice.genesisHash, evmChainId: config.evm.chainId, escrow };
  const tokens = new Map(config.markets.map((m) => [m.token.toLowerCase(), m]));
  const boardSecret = env.RESOLVER_BOARD_KEY ?? strip0x(keccak256(toBytes(`tidelock/board-key\n${evmKey.toLowerCase()}`)));
  const boardKey = boardPublicKey(boardSecret);
  const pool = new RelayPool(config.board.relays, { log });
  const signEvm = (message) => evm.wallet.signMessage({ message });

  // Risk checks on the user's EVM address, with this resolver's own sources.
  const lists = [JSON.parse(readFileSync(new URL("../../data/risk-list.json", import.meta.url), "utf8")).entries];
  const rc = config.risk ?? {};
  let listMtime = 0;
  let listed = riskIndex(...lists);
  let fileList = [];
  let urlLists = []; // downloaded lists (risk.listUrls), refreshed every few hours
  const rebuild = () => {
    listed = riskIndex(...lists, fileList, ...urlLists);
    risk = buildRisk();
    log(`risk lists: ${listed.size} addresses`);
  };
  const reloadLists = () => {
    if (!rc.listFile || !existsSync(rc.listFile)) return;
    const m = statSync(rc.listFile).mtimeMs;
    if (m === listMtime) return;
    listMtime = m;
    fileList = parseRiskList(readFileSync(rc.listFile, "utf8"), "on this resolver's list");
    rebuild();
  };
  let lastFetch = 0;
  const fetchLists = async () => {
    if (!rc.listUrls?.length || Date.now() - lastFetch < (rc.listRefreshHours ?? 6) * 3600e3) return;
    lastFetch = Date.now();
    const got = [];
    for (const u of rc.listUrls) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        got.push(parseRiskList(await res.text(), `listed by ${new URL(u).hostname}`));
      } catch (e) {
        log(`risk list ${u}: ${e.message} (keeping the previous copy)`);
        got.push(urlLists[rc.listUrls.indexOf(u)] ?? []);
      }
    }
    urlLists = got;
    rebuild();
  };
  // An API key comes from its own variable; the resolver's signing secrets are never handed out.
  const apiKeyOf = (name) => (name && !/^RESOLVER_/.test(name) ? env[name] : undefined);
  const buildRisk = () => makeRiskChecker({
    pub: evm.pub, escrow, listed, log, failClosed: rc.failClosed !== false, cacheSeconds: rc.cacheSeconds ?? 600,
    explorer: rc.explorer?.url ? { ...rc.explorer, chainId: rc.explorer.chainId ?? config.evm.chainId, apiKey: apiKeyOf(rc.explorer.envKey) } : null,
    api: rc.api?.url ? { ...rc.api, apiKey: apiKeyOf(rc.api.envKey) } : null,
  });
  let risk = buildRisk();
  reloadLists();

  // The IceRoot address that receives ROOT on a purchase is screened too, against this resolver's
  // own list of IceRoot addresses (one per line; '#' starts a comment).
  let iceListed = new Set();
  let iceListMtime = 0;
  const reloadIceList = () => {
    if (!rc.iceListFile || !existsSync(rc.iceListFile)) return;
    const mt = statSync(rc.iceListFile).mtimeMs;
    if (mt === iceListMtime) return;
    iceListMtime = mt;
    iceListed = new Set(readFileSync(rc.iceListFile, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean));
    log(`IceRoot risk list: ${iceListed.size} addresses`);
  };
  reloadIceList();

  // ------------------------------------------------------------ local state (written before acting)

  const stateFile = config.stateFile;
  // One process per state file: two processes on one file erase each other's swaps.
  const lockFile = `${stateFile}.lock`;
  let lockFd;
  const takeLock = () => {
    lockFd = openSync(lockFile, "wx", 0o600);
    writeSync(lockFd, `${process.pid} ${PROCESS_TOKEN}\n`);
  };
  try {
    takeLock();
  } catch {
    // A lock left by a process that is gone (a crash, a kill, a reboot) is taken over; one held by a
    // live process (this one included) is not.
    let pid = NaN, token = null;
    try {
      const [p, t] = readFileSync(lockFile, "utf8").trim().split(/\s+/);
      pid = Number(p);
      token = t ?? null;
    } catch {
      /* unreadable: treated as held */
    }
    let alive = true;
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        alive = err.code !== "ESRCH";
      }
    } else if (pid === process.pid && token !== PROCESS_TOKEN) {
      alive = false; // our PID, written by an earlier process (a container restarted with the same PID)
    }
    if (alive) throw new Error(`${lockFile} exists: another resolver may be running on this state file (remove it only if none is)`);
    log(`${lockFile}: left by process ${pid}, which is no longer running: taken over`);
    unlinkSync(lockFile);
    takeLock();
  }
  held.release = () => {
    try {
      closeSync(lockFd);
      unlinkSync(lockFile);
    } catch {
      /* already gone */
    }
  };
  // A missing state file is an empty state only on the very first run. If a copy or a
  // half-finished write is there, or the run is not marked as the first, refuse to start.
  if (!existsSync(stateFile) && (existsSync(`${stateFile}.bak`) || existsSync(`${stateFile}.tmp`) || !env.RESOLVER_FIRST_RUN)) {
    held.release();
    throw new Error(`${stateFile} is missing: restore it from ${stateFile}.bak / .tmp, or set RESOLVER_FIRST_RUN=1 for a new resolver`);
  }
  // The state file is replaced atomically, and the previous copy kept as .bak. A file that does not
  // parse falls back to the copy; if neither parses the resolver refuses to start rather than forget
  // what it locked. (Before each lock the chains are searched too, so even an old copy never makes
  // it lock twice for one hash lock.)
  const readState = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
  let mine;
  try {
    mine = readState(stateFile) ?? {};
  } catch {
    try {
      mine = readState(`${stateFile}.bak`) ?? {};
      log(`state file did not parse: using ${stateFile}.bak`);
    } catch {
      throw new Error(`neither ${stateFile} nor its .bak parses: fix it by hand before starting`);
    }
  }
  const save = () => {
    const old = nowS() - 30 * 24 * 3600;
    for (const [id, e] of Object.entries(mine)) if (e.done && (e.quotedAt ?? 0) < old) delete mine[id]; // finished a month ago
    const tmp = `${stateFile}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(mine));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Keep the previous copy as .bak by a hard link, then replace the file in one rename: there is
    // no moment at which stateFile does not exist.
    if (existsSync(stateFile)) {
      if (existsSync(`${stateFile}.bak`)) unlinkSync(`${stateFile}.bak`);
      linkSync(stateFile, `${stateFile}.bak`);
    }
    renameSync(tmp, stateFile);
  };
  // For steps the chain guards itself (a claim with a public secret, a refund after expiry), a
  // state write that fails must not stop the step: it is logged and the step goes ahead.
  const saveSoft = () => {
    try {
      save();
    } catch (err) {
      log(`ALERT state file not written (${err.code ?? err.message}); claims and refunds continue`);
    }
  };
  // Append-only journal of every lock this resolver makes, next to the state file, written before the
  // lock is sent. It is never rewritten, so a state file restored from an older copy cannot forget a
  // lock. Purchases: "<hash lock> <our ROOT lock id> <the user's escrow lock id>"; sales:
  // "sell <hash lock> <the user's ROOT lock id>" (our escrow lock is found by its Locked event). The
  // user's lock is named, so recovery needs no listing of the locks sent to us (anyone can fill that
  // with dust) and follows the real lock, not decoys with the same hash lock.
  const journalFile = `${stateFile}.locks`;
  const journalLines = () => (existsSync(journalFile) ? readFileSync(journalFile, "utf8").split("\n").filter(Boolean).map((x) => x.split(" ")) : []);
  const journaled = (hashLock) => journalLines().filter((x) => x[0] !== "sell" && x[0] === hashLock).map((x) => x[1]);
  const journal = (...fields) => {
    appendFileSync(journalFile, `${fields.join(" ")}\n`, { mode: 0o600 });
    const fd = openSync(journalFile, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  const usedHashLocks = new Set(Object.values(mine).map((e) => e.request?.hashLock).filter(Boolean));

  // ------------------------------------------------------------ prices and inventory

  async function inventory(m) {
    const [tokenBal, rootBal] = await Promise.all([tokenBalance(evm.pub, m.token, evm.account.address), ice.balance(iceKey.address)]);
    // Trading native ETH: keep a reserve for gas, so the resolver can always claim and refund.
    const reserve = isNative(m.token) ? BigInt(m.gasReserve ?? 10n ** 16n) : 0n;
    const rootReserve = BigInt(config.rootReserve ?? "0");
    return { tokenBal: tokenBal > reserve ? tokenBal - reserve : 0n, rootBal: rootBal > rootReserve ? rootBal - rootReserve : 0n };
  }

  const lastRef = new Map(); // token -> last accepted reference price
  async function prices(m) {
    const p = m.pricing;
    if (p.source === "fixed") return { sell: BigInt(p.sellPricePerRoot), buy: BigInt(p.buyPricePerRoot) };
    // A reference price (token units per ROOT) from HTTP JSON endpoints, with a spread each way.
    // Several sources are asked; their median is used only if they are fresh, agree with each
    // other, and did not jump since the last price: one feed that is wrong or pushed cannot set
    // the resolver's quotes.
    const urls = p.urls ?? [p.url];
    const reads = await Promise.all(urls.map(async (u) => {
      try {
        const j = await (await fetch(u, { signal: AbortSignal.timeout(10_000) })).json();
        const v = BigInt(j[p.field ?? "pricePerRoot"]);
        // A price without a usable time is not fresh: seconds, milliseconds (the usual JSON
        // convention) or an ISO date are read as such; anything else, or a time in the future, is
        // refused. A feed that gives no time at all is used only with allowUntimedFeed.
        const at = j[p.timeField ?? "timestamp"];
        if (at == null) return p.allowUntimedFeed === true && v > 0n ? v : null;
        let t = typeof at === "number" ? at : typeof at === "string" && /^\d+(\.\d+)?$/.test(at) ? Number(at) : typeof at === "string" ? Date.parse(at) / 1000 : NaN;
        if (!Number.isFinite(t)) return null;
        if (t > 1e11) t /= 1000; // milliseconds
        const age = Date.now() / 1000 - t;
        if (age > (p.maxFeedAgeSeconds ?? 60) || age < -60) return null;
        return v > 0n ? v : null;
      } catch {
        return null;
      }
    }));
    const ok = reads.filter((v) => v != null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (ok.length < (p.minSources ?? Math.min(2, urls.length))) throw new Error("price: not enough fresh sources");
    // With an even number of sources there is no middle value: each side takes the middle value
    // that is worse for a taker (the lower one for the price the resolver pays for ROOT, the higher
    // one for the price it sells ROOT at), so one source that reads high or low cannot move a
    // price against the resolver.
    const lowMid = ok[Math.floor((ok.length - 1) / 2)], highMid = ok[Math.floor(ok.length / 2)];
    const ref = (lowMid + highMid) / 2n;
    const bps = (a, b) => ((a > b ? a - b : b - a) * 10_000n) / b;
    if (bps(ok.at(-1), ok[0]) > BigInt(p.maxFeedDisagreementBps ?? 100)) throw new Error("price: the sources disagree");
    const prev = lastRef.get(m.token);
    if (prev && bps(ref, prev.v) > BigInt(p.maxFeedJumpBps ?? 300) && Date.now() - prev.at < 600_000) throw new Error("price: it jumped since the last quote");
    lastRef.set(m.token, { v: ref, at: Date.now() });
    const spread = BigInt(p.spreadBps);
    return { sell: (lowMid * (10_000n - spread)) / 10_000n, buy: (highMid * (10_000n + spread)) / 10_000n };
  }

  /**
   * Before funding a swap: has the price moved against the resolver since the quote, by more than
   * repriceToleranceBps (default 300)? Bounds what a taker gains by waiting to lock.
   */
  async function stillPriced(o, e) {
    const m = tokens.get(o.token.toLowerCase());
    const tol = BigInt(config.repriceToleranceBps ?? 300);
    const { sell, buy } = await prices(m);
    const now = quoteAmount(BigInt(o.rootAmount), o.side === "sell" ? sell : buy);
    const q = BigInt(o.tokenAmount);
    // SELL: the resolver pays q; BUY: the resolver receives q.
    return o.side === "sell" ? q * 10_000n <= now * (10_000n + tol) : q * 10_000n >= now * (10_000n - tol);
  }

  // Requests being quoted right now: their inventory is reserved before the first await, so two
  // requests handled at the same time can never both draw on the same inventory or hash lock.
  const pending = new Map(); // request id -> { token, side, amount }

  /**
   * What open quotes, quotes being made and taken-but-unfilled swaps still need from the inventory.
   * A quote reserves inventory for exactly as long as it can still be taken (validUntil plus the
   * lock grace), the same window onTake and the loop honour, so a quote is never honoured after its
   * inventory was offered to someone else. `untaken` is the part held by quotes nobody took yet.
   */
  function committed(token) {
    let tok = 0n, root = 0n, untakenTok = 0n, untakenRoot = 0n;
    const t = nowS();
    for (const e of Object.values(mine)) {
      if (!e.commit || e.done || e.released || e.myLock) continue;
      if (!e.userLock && t > e.quote.validUntil + timing.orderLockWindowSeconds) continue;
      const ct = e.commit.token && sameEvm(e.request.token, token) ? BigInt(e.commit.token) : 0n;
      const cr = e.commit.root ? BigInt(e.commit.root) : 0n;
      tok += ct;
      root += cr;
      if (!e.userLock || !e.lockSeen) {
        untakenTok += ct;
        untakenRoot += cr;
      }
    }
    for (const p of pending.values()) {
      if (p.side === "sell" && sameEvm(p.token, token)) (tok += p.amount), (untakenTok += p.amount);
      if (p.side === "buy") (root += p.amount), (untakenRoot += p.amount);
    }
    return { token: tok, root, untakenTok, untakenRoot };
  }

  async function available(m) {
    const inv = await inventory(m);
    const c = committed(m.token);
    // Quotes nobody has taken may hold at most this share of the inventory (default half): requests
    // cost nothing to send, so they must never be able to reserve the whole book.
    const share = BigInt(Math.round((config.maxUntakenShare ?? 0.5) * 10_000));
    const free = (bal, used) => (bal > used ? bal - used : 0n);
    return {
      token: free(inv.tokenBal, c.token), root: free(inv.rootBal, c.root),
      untakenToken: free((inv.tokenBal * share) / 10_000n, c.untakenTok), untakenRoot: free((inv.rootBal * share) / 10_000n, c.untakenRoot),
    };
  }

  // ------------------------------------------------------------ the registry entry

  async function announce() {
    const entries = [];
    for (const m of config.markets) {
      try {
        const [{ sell, buy }, av] = await Promise.all([prices(m), available(m)]);
        const minRoot = BigInt(m.limits.minRoot), cap = BigInt(m.limits.maxRoot);
        const sellMax = min(cap, sell > 0n ? (av.token * 10n ** 18n) / sell : 0n);
        const buyMax = min(cap, av.root);
        entries.push({
          token: m.token, symbol: m.symbol, decimals: m.decimals,
          sell: sellMax >= minRoot ? { pricePerRoot: sell.toString(), minRoot: minRoot.toString(), maxRoot: sellMax.toString() } : null,
          buy: buyMax >= minRoot ? { pricePerRoot: buy.toString(), minRoot: minRoot.toString(), maxRoot: buyMax.toString() } : null,
        });
      } catch (e) {
        log(`announce ${m.symbol}: ${e.message}`);
      }
    }
    const ev = await makeAnnounce({ boardSecret, boardKey, signEvm, evm: evm.account.address, ice: iceKey.address, market, markets: entries, name: config.name ?? "", ttlSeconds: config.announceTtlSeconds ?? 600 });
    await pool.publish(ev).catch((e) => log(`announce: ${e.message}`));
  }

  // ------------------------------------------------------------ requests and quotes

  const perAuthor = new Map(); // board key -> [timestamps]
  let quoteTimes = []; // every quote signed in the last minute, all requesters together
  // perAuthor keys are free to mint: drop the idle ones every minute.
  const sweep = setInterval(() => {
    const t = Date.now() - 60_000;
    for (const [k, v] of perAuthor) if (!v.some((x) => x > t)) perAuthor.delete(k);
  }, 60_000);
  sweep.unref?.();
  const recentOf = (map, k, n) => {
    const r = (map.get(k) ?? []).filter((t) => t > Date.now() - 60_000);
    map.set(k, r);
    return r.length >= n;
  };
  async function onRequest(ev) {
    if (powBits(ev.id) < (config.minRequestPowBits ?? REQUEST_POW_BITS)) return; // see REQUEST_POW_BITS
    const r = readRequest(ev, market, hrp);
    if (!r || mine[r.id] || pending.has(r.id)) return;
    const m = tokens.get(r.token.toLowerCase());
    if (!m) return;
    // Throttles. Board keys and hash locks are free to mint, so the limits that matter are per user
    // address and for the resolver as a whole (maxQuotesPerMinute).
    if (recentOf(perAuthor, r.pubkey, 5)) return;
    quoteTimes = quoteTimes.filter((t) => t > Date.now() - 60_000);
    if (quoteTimes.length >= (config.maxQuotesPerMinute ?? 120)) return log(`request ${r.id.slice(0, 8)}: quote budget for this minute used up`);
    const root = BigInt(r.rootAmount);
    if (root < BigInt(m.limits.minRoot) || root > BigInt(m.limits.maxRoot)) return;
    if (usedHashLocks.has(r.hashLock)) return log(`request ${r.id.slice(0, 8)}: a hash lock seen before, not quoted`);
    if (r.userIce === iceKey.address || sameEvm(r.userEvm, evm.account.address)) return;
    // Reserve the hash lock and a place in the books before the first await (see `pending`).
    usedHashLocks.add(r.hashLock);
    pending.set(r.id, { side: r.side, token: r.token, amount: 0n, payer: r.side === "sell" ? r.userIce : r.userEvm.toLowerCase() });
    for (const k of [r.pubkey]) perAuthor.get(k).push(Date.now());
    quoteTimes.push(Date.now());
    let kept = false;
    try {
      reloadIceList();
      if (iceListed.has(r.userIce.toLowerCase())) return log(`request ${r.id.slice(0, 8)}: ${r.userIce} refused (on this resolver's IceRoot list)`);
      const { sell, buy } = await prices(m);
      const tokenAmount = quoteAmount(root, r.side === "sell" ? sell : buy);
      if (tokenAmount === 0n) return;
      if (tokenAmount > caps.get(m.token.toLowerCase())) return log(`request ${r.id.slice(0, 8)}: above the escrow's cap per lock`);
      const av = await available(m);
      const need = r.side === "sell" ? tokenAmount : root;
      if (r.side === "sell" && (need > av.token || need > av.untakenToken)) return log(`request ${r.id.slice(0, 8)}: not enough ${m.symbol}`);
      if (r.side === "buy" && (need > av.root || need > av.untakenRoot)) return log(`request ${r.id.slice(0, 8)}: not enough ROOT`);
      pending.get(r.id).amount = need; // held from here on, while the screening and the signing run
      // Proof of funds: the user must hold what it would lock (ROOT and its fee on a sale, the
      // tokens on a purchase), and one funded address has at most two open quotes at a time. Free
      // keys and made-up addresses get no quote, so quotes cannot be farmed for nothing.
      const payer = r.side === "sell" ? r.userIce : r.userEvm.toLowerCase();
      const payerOf = (q) => (q.side === "sell" ? q.userIce : q.userEvm.toLowerCase());
      // Quotes already made, and requests from the same payer being quoted right now (pending).
      // The cap is per paying address (the one that must hold the funds), never per address merely
      // named: a sale names an Ethereum recipient that anyone could fill with someone else's address,
      // so counting it would let a stranger use up that person's quotes.
      // A take whose lock was never seen to match its order (a made-up id, a lock in another asset)
      // still counts until it is released: taking a quote must not free the payer's place.
      const unseen = (x) => x.userLock && !x.lockSeen && !x.myLock && !x.lockTx && nowS() <= x.quote.validUntil + timing.orderLockWindowSeconds + (config.lockSeenGraceSeconds ?? 600);
      const open = Object.values(mine).filter((x) => !x.done && !x.released && (!x.userLock ? nowS() <= x.quote.validUntil + timing.orderLockWindowSeconds : unseen(x)) && payerOf(x.request) === payer).length
        + [...pending.entries()].filter(([id, p]) => id !== r.id && p.payer === payer).length;
      if (open >= (config.maxOpenQuotesPerPayer ?? 2)) return log(`request ${r.id.slice(0, 8)}: this address already has open quotes`);
      const has = r.side === "sell" ? await ice.balance(r.userIce) : await tokenBalance(evm.pub, r.token, r.userEvm);
      if (has < (r.side === "sell" ? root : tokenAmount)) return log(`request ${r.id.slice(0, 8)}: the user does not hold what it would lock`);
      const screened = await risk.check(r.userEvm);
      if (!screened.ok) return log(`request ${r.id.slice(0, 8)}: ${r.userEvm} refused (${screened.reason})`);
      const qEv = await makeQuote({ boardSecret, signEvm, request: r, resolverEvm: evm.account.address, resolverIce: iceKey.address, tokenAmount, ttlSeconds: config.quoteTtlSeconds ?? 300 });
      const quote = { ...JSON.parse(qEv.content), id: qEv.id, pubkey: qEv.pubkey };
      // The IceRoot height at the quote: a seller's lock made much later is a withheld lock.
      const quoteHeight = r.side === "sell" ? (await iceStatus().catch(() => null))?.height ?? null : null;
      // And the Ethereum time at the quote: a buyer's lock is judged on chain time, not this clock.
      const quoteChainTime = r.side === "buy" ? await evmChainNow(evm.pub).catch(() => null) : null;
      mine[r.id] = { request: r, quote, commit: r.side === "sell" ? { token: tokenAmount.toString() } : { root: r.rootAmount }, quotedAt: nowS(), quoteHeight, quoteChainTime };
      kept = true;
      pending.delete(r.id);
      save();
      await pool.publish(qEv).catch((e) => log(`quote ${r.id.slice(0, 8)}: ${e.message}`));
      log(`${r.side} ${r.id.slice(0, 8)}: quoted ${tokenAmount} ${m.symbol} units for ${r.rootAmount} ROOT units`);
    } finally {
      pending.delete(r.id);
      // Not quoted: the hash lock is not taken. (A quoted one stays used for good.)
      if (!kept) usedHashLocks.delete(r.hashLock);
    }
  }

  /** True if another swap of this resolver already rests on this lock id: one lock backs one swap. */
  // Only a swap whose lock was checked against its own order (lockSeen) or that already acted holds a
  // lock id: a take naming somebody else's lock blocks nobody.
  const lockTaken = (lockId, self) => Object.values(mine).some((x) => x !== self && x.userLock && (x.lockSeen || x.lockTx || x.myLock) && strip0x(String(x.userLock)) === strip0x(String(lockId)));

  function onTake(ev) {
    // The pool verified the event once. Only the swap it names is looked at, so a TAKE costs one
    // check whatever the number of open quotes.
    const named = new Set(ev.tags.filter((t) => t[0] === "e").map((t) => t[1]));
    for (const e of Object.values(mine)) {
      if (e.userLock || e.done) continue;
      if (e.request.pubkey !== ev.pubkey || !named.has(e.request.id)) continue;
      const t = readTake(ev, e.request, e.quote);
      if (!t) continue;
      if (nowS() > e.quote.validUntil + timing.orderLockWindowSeconds) return log(`${e.request.side} ${e.request.id.slice(0, 8)}: taken too late, ignored`);
      if (lockTaken(t.lockId, e)) return log(`${e.request.side} ${e.request.id.slice(0, 8)}: that lock already backs another swap, ignored`);
      e.userLock = t.lockId;
      save();
      log(`${e.request.side} ${e.request.id.slice(0, 8)}: taken, the user's lock is ${t.lockId.slice(0, 10)}`);
      return;
    }
  }

  // If a TAKE never reached us, look for the user's lock on chain (the hash lock identifies it).
  async function findUserLock(e) {
    const o = orderOf(e.request, e.quote);
    if (o.side === "sell") {
      const locks = await ice.incomingHashLocks(iceKey.address);
      for (const l of locks) {
        if (l.sender !== o.userIce || BigInt(l.amount) !== BigInt(o.rootAmount)) continue;
        if (lockTaken(l.lock_id, e)) continue;
        const full = await ice.lock(l.lock_id);
        if (full && strip0x(full.hashLock) === o.hashLock) return l.lock_id;
      }
    } else {
      const logs = await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { recipient: evm.account.address, sender: o.userEvm }, fromBlock: BigInt(config.evm.fromBlock ?? 0) });
      const hit = logs.find((x) => strip0x(x.args.hashLock) === o.hashLock && !lockTaken(x.args.lockId, e));
      if (hit) return strip0x(hit.args.lockId);
    }
    return null;
  }

  // ------------------------------------------------------------ executing one swap

  function wait(o, e, reason) {
    if (e.waiting !== reason) log(`${o.side} ${o.id.slice(0, 8)}: waiting: ${reason}`);
    e.waiting = reason;
  }

  async function postLocked(e) {
    if (e.posted) return;
    const ev = makeLocked(boardSecret, { request: e.request, quote: e.quote, lockId: e.myLock });
    await pool.publish(ev).then(() => { e.posted = true; save(); }).catch((err) => log(`locked message: ${err.message}`));
  }

  // SELL: the user's ROOT lock comes first; we lock tokens, then claim the ROOT with the secret.
  async function handleSell(o, e) {
    if (!e.lockTx) {
      // Already locked for this hash lock (a state file restored from a copy made before our lock)?
      // Adopt it FIRST: the checks below judge a NEW lock (time left, price, inventory) and may
      // refuse or close the swap, while ours is already out and must be followed to its claim.
      const prior = (await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address, recipient: o.userEvm }, fromBlock: BigInt(config.evm.fromBlock ?? 0) })).find((x) => strip0x(x.args.hashLock) === o.hashLock);
      if (prior) {
        e.lockTx = prior.transactionHash;
        e.myLock = strip0x(prior.args.lockId);
        save();
        return wait(o, e, "found an earlier lock of ours for this swap");
      }
      if (lockTaken(e.userLock, e)) {
        e.done = true;
        return wait(o, e, "that lock already backs another swap");
      }
      const lock = await iceLock(e.userLock);
      if (lock && lock.state !== "open") {
        e.done = true; // the user took its ROOT back (or it was claimed) before we locked: nothing to do
        return wait(o, e, `the user's lock is ${lock.state}`);
      }
      const tip = await iceStatus();
      // "Seen" (counted as taken, outside maxUntakenShare) only for a lock that would pass every
      // term of the funding check once final: kind, asset, parties, amount, hash lock and expiry. A
      // lock of another asset, or one that expires too soon, stays an untaken quote.
      if (lock && !e.lockSeen && Number.isSafeInteger(lock.createdHeight) && resolverChecksUserIceLock({ order: o, lock, tip: { ...tip, finalizedHeight: Math.max(lock.createdHeight, tip.finalizedHeight ?? 0) }, timing, nowSeconds: 0 }).ok) {
        e.lockSeen = true;
        save();
      }
      // The first lock must have been made while the quote could be taken: a lock signed in advance
      // and broadcast later (once the price moved) is not funded.
      const lateBlocks = Math.ceil((e.quote.validUntil + timing.orderLockWindowSeconds - e.quotedAt) / timing.blockSeconds) + (config.lockLateSlackBlocks ?? 15);
      if (lock && Number.isSafeInteger(e.quoteHeight) && lock.createdHeight > e.quoteHeight + lateBlocks) {
        e.done = true;
        return wait(o, e, "the user's lock was made after the quote could be taken");
      }
      const check = resolverChecksUserIceLock({ order: o, lock, tip, timing, nowSeconds: await evmChainNow(evm.pub) });
      if (!check.ok) {
        // A lock that can never pass (it expires too soon, it is for other terms) frees the inventory
        // once the quote can no longer be taken; one that is only not final yet is waited for.
        if (!/not final|not on chain/.test(check.reason) && nowS() > e.quote.validUntil + timing.orderLockWindowSeconds + (config.lockSeenGraceSeconds ?? 600)) {
          e.released = true;
          e.done = true;
        }
        return wait(o, e, check.reason);
      }
      if (!(await stillPriced(o, e))) return wait(o, e, "the price moved too far since the quote");
      // The ROOT claim must be signable under the fee ceiling BEFORE the tokens are locked: the
      // ceiling is met only at the claim, when it is too late to back out. The probe draft is
      // signed and dropped, never submitted.
      try {
        await signEach((n, ctx) => core.htlcClaim(chain, iceKey, n, ctx, { lockId: e.userLock, secret: "00".repeat(32) }));
      } catch (err) {
        if (/FeeTooHigh|FeeUnknown/.test(err.code ?? err.message)) return wait(o, e, `a claim could not be signed now (${err.message}): not locking`);
        throw err;
      }
      if ((await tokenBalance(evm.pub, o.token, evm.account.address)) < BigInt(o.tokenAmount) + (isNative(o.token) ? 10n ** 15n : 0n)) return wait(o, e, "not enough inventory to lock now");
      // The lock is sent with a nonce recorded first: after a crash or an RPC error, a lock that may
      // still be pending is recognised by its nonce and never sent twice.
      // Never while a transaction of ours is still in the pool: it may be this very lock, sent by a
      // step that outlived stepTimeoutMs or before a restart from .bak (the prior search sees mined
      // events only).
      const [inPool, mined] = await Promise.all(["pending", "latest"].map((blockTag) => evm.pub.getTransactionCount({ address: evm.account.address, blockTag })));
      if (inPool > mined) return wait(o, e, "a transaction of ours is still in the pool: not locking now");
      // A step that took longer than stepTimeoutMs decided on reads that are that old: decide again.
      if (Date.now() - stepStarted.get(e.request.id) > (config.stepTimeoutMs ?? 60_000)) return wait(o, e, "this step took too long: checking again before locking");
      journal("sell", o.hashLock, strip0x(String(e.userLock))); // append-only, synced, before the lock is sent
      e.lockNonce = inPool;
      e.lockTx = "pending";
      save();
      const hash = await evm.wallet.writeContract({
        address: escrow, abi: ESCROW_ABI, functionName: "lock", nonce: e.lockNonce,
        args: [o.token, o.userEvm, BigInt(o.tokenAmount), with0x(o.hashLock), BigInt(check.evmExpiry)],
        ...(isNative(o.token) ? { value: BigInt(o.tokenAmount) } : {}),
      });
      e.lockTx = hash;
      save();
      const { lockId } = await lockIdOf(evm.pub, hash);
      e.myLock = strip0x(lockId);
      save();
      log(`sell ${o.id.slice(0, 8)}: locked ${o.tokenAmount} token units for the user, lock ${e.myLock.slice(0, 10)}`);
    }
    if (e.lockTx === "pending" && !e.myLock) {
      // We stopped between deciding to lock and learning the hash: never lock again blindly.
      const logs = await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address, recipient: o.userEvm }, fromBlock: BigInt(config.evm.fromBlock ?? 0) });
      const hit = logs.find((x) => strip0x(x.args.hashLock) === o.hashLock);
      if (hit) e.myLock = strip0x(hit.args.lockId);
      else {
        // Not mined (yet). Only once the recorded nonce is used up on chain without our lock is it
        // certain nothing went out; until then the lock may still be in a mempool.
        const mined = await evm.pub.getTransactionCount({ address: evm.account.address, blockTag: "latest" });
        if (e.lockNonce == null || mined <= e.lockNonce) return wait(o, e, "a lock may still be pending: not locking again");
        const again = await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address, recipient: o.userEvm }, fromBlock: BigInt(config.evm.fromBlock ?? 0) });
        const hit2 = again.find((x) => strip0x(x.args.hashLock) === o.hashLock);
        if (hit2) e.myLock = strip0x(hit2.args.lockId);
        else e.lockTx = null; // the nonce went to something else: nothing of ours went out
      }
      save();
      return;
    }
    if (e.lockTx && e.lockTx !== "pending" && !e.myLock) {
      e.myLock = strip0x((await lockIdOf(evm.pub, e.lockTx)).lockId); // recovering after a restart
      save();
    }
    if (e.myLock) await postLocked(e);
    if (e.myLock && !e.claimTx) {
      const secret = await revealedSecret(evm.pub, escrow, with0x(e.myLock));
      if (secret) {
        e.secret = strip0x(secret);
        saveSoft();
        const lock = await iceLockAny(e.userLock);
        const tip = await statusAny(apis);
        if (!lock) return wait(o, e, "no relay shows the user's lock");
        if (lock.state !== "open") {
          // No relay that answered shows it open. Give up only on what every relay shows in a final
          // block; until then send the claim anyway (the chain refuses it if the lock is closed).
          const agreed = await iceLock(e.userLock).catch(() => null);
          const st = await iceStatus().catch(() => null);
          const closedFinal = agreed && agreed.state !== "open" && Number.isSafeInteger(agreed.closedHeight) && Number.isSafeInteger(st?.finalizedHeight) && agreed.closedHeight <= st.finalizedHeight;
          if (closedFinal) {
            e.claimTx = `already ${agreed.state}`;
            save();
            return;
          }
        }
        if (tip.height > iceClaimDeadline(lock, timing)) log(`sell ${o.id.slice(0, 8)}: late claim, height ${tip.height} past the aim ${iceClaimDeadline(lock, timing)}`);
        const signed = await signAndSubmit((n, ctx) => core.htlcClaim(chain, iceKey, n, ctx, { lockId: e.userLock, secret: e.secret }), (x) => {
          e.claimTx = x[0].id;
          e.claimSentAt = Date.now();
          saveSoft();
        });
        log(`sell ${o.id.slice(0, 8)}: claimed the user's ROOT, tx ${signed[0].id.slice(0, 10)} (${signed.length} cop${signed.length > 1 ? "ies" : "y"})`);
        saveSoft();
      } else {
        const l = await readEvmLock(evm.pub, escrow, with0x(e.myLock));
        if (l?.state === 1 && (await evmNow(evm.pub)) >= l.expiry && !e.refundTx) {
          e.refundTx = await evmRefund(evm, escrow, with0x(e.myLock));
          save();
          log(`sell ${o.id.slice(0, 8)}: the user never claimed; tokens refunded`);
        } else if (l?.state === 3) {
          // final only when deeper than the tolerated reorganization depth, like the BUY claim
          const at = await refundBlock(evm.pub, escrow, with0x(e.myLock), BigInt(config.evm.fromBlock ?? 0));
          if (at != null && (await confirmationsOf(evm.pub, at)) > (config.evm.minConfirmations ?? 12)) {
            e.refundConfirmed = true;
            save();
          }
        } else if (e.refundTx && l?.state === 1) {
          delete e.refundTx; // dropped by a reorganization: the next pass refunds again
          save();
        }
      }
    }
    if (e.claimTx && !e.claimConfirmed && !String(e.claimTx).startsWith("already")) {
      const agreed = await iceLock(e.userLock).catch(() => null);
      const tip = await iceStatus().catch(() => null);
      const seen = await iceLockAny(e.userLock);
      // Confirmed only when every relay shows it claimed in a final block; until then, any relay
      // that still shows it open gets the claim again.
      if (agreed?.state === "claimed" && Number.isSafeInteger(agreed.closedHeight) && Number.isSafeInteger(tip?.finalizedHeight) && agreed.closedHeight <= tip.finalizedHeight) e.claimConfirmed = true;
      else if (agreed?.state === "refunded" && Number.isSafeInteger(agreed.closedHeight) && Number.isSafeInteger(tip?.finalizedHeight) && agreed.closedHeight <= tip.finalizedHeight) e.claimTx = "already refunded"; // lost, on every relay's word
      else if (seen?.state === "open" && Date.now() - (e.claimSentAt ?? 0) > 30_000) {
        // Not in a block after a minute: the pool may have dropped it. A second claim of the same
        // lock is harmless (the chain takes one), so sign it again with a fresh nonce.
        e.claimSentAt = Date.now();
        await signAndSubmit((n, ctx) => core.htlcClaim(chain, iceKey, n, ctx, { lockId: e.userLock, secret: e.secret })).catch((err) => log(`resubmit: ${err.message}`));
      }
      save();
    }
  }

  // BUY: the user's token lock comes first; we lock ROOT, then claim the tokens with the secret.
  async function handleBuy(o, e) {
    if (!e.myLock) {
      // Already locked ROOT for this hash lock (a state file restored from a copy made before our
      // lock)? Adopt it FIRST, before the checks of a NEW lock (time left, finality, price), which
      // may wait for good or close the swap while our lock is out and its claim must be followed.
      // The node lists OPEN locks only (/account/locks has no other state), so a lock the user has
      // already claimed is invisible there: the journal of every lock this resolver ever signed is
      // asked, through /lock, which also answers for closed locks.
      for (const id of journaled(o.hashLock)) {
        const full = await iceLockAny(id).catch(() => null);
        if (full && full.sender === iceKey.address && strip0x(full.hashLock) === o.hashLock) {
          e.myLock = id;
          e.onChain = true;
          save();
          return wait(o, e, `found an earlier ROOT lock of ours for this swap in the journal (${full.state})`);
        }
        if (!full) return wait(o, e, "a journaled ROOT lock for this hash lock is not visible yet: not locking again");
      }
      const userLock = with0x(e.userLock);
      const evmLockView = await readEvmLock(evm.pub, escrow, userLock);
      if (evmLockView && evmLockView.state !== 1) {
        e.done = true; // refunded (or claimed) before we locked: nothing to do
        return wait(o, e, "the user's lock is closed");
      }
      if (lockTaken(e.userLock, e)) {
        e.done = true;
        return wait(o, e, "that lock already backs another swap");
      }
      const block = await lockBlock(evm.pub, escrow, userLock, BigInt(config.evm.fromBlock ?? 0));
      // "Seen" only for a lock that passes every static term of the funding check (token included:
      // a few wei of ETH must not stand for a USDC amount), confirmations aside.
      const nowChain = await evmNow(evm.pub);
      if (evmLockView && evmLockView.state === 1 && !e.lockSeen && resolverChecksUserEvmLock({ order: o, evmLock: evmLockView, nowSeconds: nowChain, confirmations: Number.MAX_SAFE_INTEGER, timing, minConfirmations: 0, iceTip: { height: 0, lowHeight: 0 } }).ok) {
        e.lockSeen = true;
        save();
      }
      if (block != null) {
        const at = Number((await evm.pub.getBlock({ blockNumber: BigInt(block) })).timestamp);
        const base = e.quoteChainTime ?? e.quotedAt; // chain time at the quote
        if (at > base + (e.quote.validUntil - e.quotedAt) + timing.orderLockWindowSeconds + (config.lockLateSlackSeconds ?? 60)) {
          e.done = true;
          return wait(o, e, "the user's lock was made after the quote could be taken");
        }
      }
      const iceTip = await iceStatus();
      // A hash lock is claimable while the FINALIZED height is below its expiry (htlc.rs), so a lag in
      // finality lengthens the ROOT lock past the time budget below. No ROOT is locked while finality
      // is behind or unknown.
      const maxLag = config.ice.maxFinalityLagBlocks ?? 150;
      if (!Number.isSafeInteger(iceTip.finalizedHeight) || iceTip.height - iceTip.finalizedHeight > maxLag) return wait(o, e, `IceRoot finality is ${Number.isSafeInteger(iceTip.finalizedHeight) ? `${iceTip.height - iceTip.finalizedHeight} blocks` : "unknown and"} behind: not locking ROOT`);
      const check = resolverChecksUserEvmLock({
        // minConfirmations is the reorganization depth tolerated: act one block deeper than that.
        order: o, evmLock: evmLockView, nowSeconds: await evmNow(evm.pub), confirmations: (await confirmationsOf(evm.pub, block)) - 1,
        timing, minConfirmations: config.evm.minConfirmations ?? 12, iceTip,
      });
      if (!check.ok) {
        // A lock that can never pass (another token, less than quoted, too short) frees the inventory
        // once the quote can no longer be taken, as on a sale; one only waiting for confirmations is
        // waited for.
        if (!/waiting for confirmations/.test(check.reason) && nowS() > e.quote.validUntil + timing.orderLockWindowSeconds + (config.lockSeenGraceSeconds ?? 600)) {
          e.released = true;
          e.done = true;
        }
        return wait(o, e, check.reason);
      }
      if (!(await stillPriced(o, e))) return wait(o, e, "the price moved too far since the quote");
      for (const l of await ice.incomingHashLocks(o.userIce)) {
        if (l.sender !== iceKey.address) continue;
        const full = await ice.lock(l.lock_id).catch(() => null);
        if (full && strip0x(full.hashLock) === o.hashLock) {
          e.myLock = l.lock_id;
          e.onChain = true; // read from the chain: the claim step then reads its secret if claimed
          save();
          return wait(o, e, `found an earlier ROOT lock of ours for this swap (${full.state})`);
        }
      }
      // One copy only (two copies with consecutive nonces could both land), signed with a nonce
      // every relay that answers agrees on, and never while a transaction of ours is in the pool
      // (after a step that outlived stepTimeoutMs, or a restart from .bak, it may be a lock).
      // The nonce is read, the lock signed and submitted in one IceRoot write turn (see iceSend).
      const why = await iceSend(async () => {
        const accs = (await Promise.allSettled(apis.map((a) => a.account(iceKey.address)))).filter((r) => r.status === "fulfilled").map((r) => r.value);
        if (!accs.length) return "no relay answered for our account";
        if (new Set(accs.map((a) => String(a.nextNonce))).size > 1) return "the relays disagree about our nonce: not locking";
        const acc = accs[0];
        if (acc.nextNonce - 1n > acc.nonce) return "a transaction of ours is still in the pool: not locking now";
        if (Date.now() - stepStarted.get(e.request.id) > (config.stepTimeoutMs ?? 60_000)) return "this step took too long: checking again before locking";
        const signed = core.htlcLock(chain, iceKey, acc.nextNonce, await ice.buildContext(), {
          recipient: o.userIce, amount: BigInt(o.rootAmount), hashLock: o.hashLock, expiryHeight: check.iceExpiryHeight,
        });
        e.myLock = signed.lockId; // the lock id is the transaction id: known before it is sent
        e.myLockBytes = signed.bytes;
        journal(o.hashLock, signed.lockId, strip0x(String(e.userLock))); // append-only, synced: survives a rollback of the state file
        save();
        await iceSubmit(signed.bytes);
        return null;
      });
      if (why) return wait(o, e, why);
      log(`buy ${o.id.slice(0, 8)}: locked ${o.rootAmount} ROOT units for the user, lock ${e.myLock.slice(0, 10)}`);
    }
    if (e.myLock && !e.onChain) {
      // Our own lock, already sent: any relay that shows it is enough to start watching it. Agreement
      // here let one relay that answers 404 hide the user's claim until the token lock expired.
      const onChain = await iceLockAny(e.myLock);
      if (!onChain) {
        if (e.myLockBytes) await iceSubmit(e.myLockBytes).catch(() => {});
        else if (e.recovered) {
          // A journaled lock not on chain yet (still in a mempool, or never sent): watched until it
          // lands, or until the user's lock is closed and there is nothing left to claim.
          const ul = await readEvmLock(evm.pub, escrow, with0x(e.userLock));
          if (ul && ul.state !== 1) {
            e.done = true;
            save();
          } else wait(o, e, "our journaled ROOT lock is not on chain yet");
        }
        return;
      }
      if (e.recovered && e.request.rootAmount === "0") Object.assign(e.request, { rootAmount: onChain.amount.toString(), userIce: onChain.recipient });
      e.onChain = true;
      delete e.myLockBytes;
      save();
    }
    if (e.onChain) await postLocked(e);
    if (e.onChain && !e.claimTx) {
      // Any relay that shows the claim and a secret that opens the user's lock is enough to claim:
      // the secret is checked here, and the escrow checks it again.
      const reads = (await Promise.allSettled(apis.map((a) => a.lock(e.myLock)))).filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
      const opens = (x) => x?.state === "claimed" && x.secret && strip0x(sha256(with0x(strip0x(x.secret)))) === strip0x(o.hashLock);
      const lock = reads.find(opens) ?? reads.find((x) => x.state === "open") ?? reads[0];
      if (opens(lock)) {
        e.secret = strip0x(lock.secret);
        saveSoft();
        const userLock = await readEvmLock(evm.pub, escrow, with0x(e.userLock));
        if (userLock?.state === 1) {
          e.claimTx = await evmClaim(evm, escrow, with0x(e.userLock), with0x(e.secret));
          log(`buy ${o.id.slice(0, 8)}: claimed the user's tokens, tx ${e.claimTx.slice(0, 10)}`);
        } else if (userLock?.state === 2) {
          // Paid, but by someone else's claim: it must reach the same depth as ours before the swap
          // ends (the block below drops the marker and claims again if a reorganization undoes it).
          e.claimTx = "claimed by another";
        } else e.claimTx = `already ${userLock?.state}`;
        save();
      } else if (lock?.state === "open" && lock.expiryFinal && (!e.refundTx || Date.now() - (e.refundSentAt ?? 0) > 120_000)) {
        await signAndSubmit((n, ctx) => core.htlcRefund(chain, iceKey, n, ctx, { lockId: e.myLock }), (x) => {
          e.refundTx = x[0].id;
          e.refundSentAt = Date.now();
          save();
        });
        log(`buy ${o.id.slice(0, 8)}: the user never claimed; ROOT refunded`);
      } else if (reads.some((x) => x.state === "open" && x.expiryFinal) && (!e.refundTx || Date.now() - (e.refundSentAt ?? 0) > 120_000)) {
        // Some relay shows the refund due even if the first open answer does not: send it (the chain
        // judges a refund, so a relay that lies cannot make it unsafe).
        await signAndSubmit((n, ctx) => core.htlcRefund(chain, iceKey, n, ctx, { lockId: e.myLock }), (x) => {
          e.refundTx = x[0].id;
          e.refundSentAt = Date.now();
          save();
        });
      } else if (lock?.state === "refunded") {
        // Ends the swap: only when every relay shows it refunded in a final block. One relay's
        // "refunded" while the others fail must not stop the watch for the user's claim.
        const agreed = await iceLock(e.myLock).catch(() => null);
        const tip = await iceStatus().catch(() => null);
        if (agreed?.state === "refunded" && Number.isSafeInteger(agreed.closedHeight) && Number.isSafeInteger(tip?.finalizedHeight) && agreed.closedHeight <= tip.finalizedHeight) e.refundConfirmed = true;
      }
    }
    // Our claim of the user's tokens counts only once it is deep enough: a reorganization that drops
    // it would otherwise leave the swap marked done while the user's lock runs to its expiry and
    // refunds. Dropped (the lock shows open again): forget the claim, so the next pass sends it again.
    if (e.claimTx && !e.claimConfirmed && !String(e.claimTx).startsWith("already")) {
      const ul = await readEvmLock(evm.pub, escrow, with0x(e.userLock));
      if (ul?.state === 2) {
        const at = await claimBlock(evm.pub, escrow, with0x(e.userLock), BigInt(config.evm.fromBlock ?? 0));
        if (at != null && (await confirmationsOf(evm.pub, at)) > (config.evm.minConfirmations ?? 12)) {
          e.claimConfirmed = true;
          save();
        }
      } else if (ul?.state === 1) {
        log(`buy ${o.id.slice(0, 8)}: our claim ${String(e.claimTx).slice(0, 10)} is no longer on chain; claiming again`);
        delete e.claimTx;
        save();
      } else if (ul?.state === 3) {
        e.claimTx = "already 3"; // refunded to the user: nothing left to claim
        save();
      }
    }
  }

  // ------------------------------------------------------------ swaps the state file does not know

  /**
   * A state file restored from an older copy does not know the swaps made since. The journal still
   * lists every ROOT lock signed, and the escrow every token lock made: each such lock of ours whose
   * hash lock is not in the state becomes a swap to follow again, so the other side is claimed once
   * the secret is public, and ours refunded at expiry. (The journal already keeps the resolver from
   * locking twice; this keeps it from forgetting to claim.)
   *
   * The journal names the user's lock of each swap, so the real lock is followed and decoys with the
   * same hash lock are not (claiming a 1-unit decoy costs more than it brings), and no listing of the
   * locks sent to us is needed (anyone can fill it with dust, and it is read only up to 5 000).
   * Only lines written before the user's lock was journaled fall back to every open lock to us with
   * that hash lock. A journaled ROOT lock no relay shows yet (still in a mempool) is followed until it
   * lands; an escrow lock of ours that lands after a complete pass runs the recovery again (see
   * watchOwnLocks). Locks are read from every relay; a read that fails leaves the pass incomplete,
   * and the loop runs it again until one completes.
   * Returns true when the pass read everything it needed.
   */
  // Locks of ours that recovery found closed for good (every leg closed a day ago or more): later
  // passes skip them, so a pass costs what changed since, not the whole history again (the state file
  // drops finished swaps after 30 days, and every pass used to read each of them on every relay).
  // Append-only; losing it only costs reads.
  const closedFile = `${stateFile}.closed`;
  const closedForGood = new Set(existsSync(closedFile) ? readFileSync(closedFile, "utf8").split("\n").filter(Boolean) : []);
  const closeForGood = (id) => {
    if (closedForGood.has(id)) return;
    closedForGood.add(id);
    try { appendFileSync(closedFile, `${id}\n`, { mode: 0o600 }); } catch { /* only costs reads */ }
  };
  const DAY = 86_400;
  // Recovery reads at a bounded pace past its first reads, newest first: public relays and RPCs
  // limit requests per client, and a burst here must not use up what the claims and refunds of the
  // loop need. A short pass (a fresh start, one late lock of ours) is not slowed down.
  let paced = 0;
  const pace = () => (++paced <= (config.recoveryBurstReads ?? 50) ? Promise.resolve() : new Promise((r) => setTimeout(r, config.recoveryReadDelayMs ?? 500)));

  async function recoverFromChain() {
    let complete = true;
    paced = 0;
    const tipH = (await statusAny(apis).catch(() => null))?.height ?? null;
    const evmNowS = await evmNow(evm.pub).catch(() => null);
    const oldClosedIce = (l) => l.state !== "open" && Number.isSafeInteger(l.closedHeight) && tipH != null && l.closedHeight + Math.ceil(DAY / timing.blockSeconds) < tipH;
    const oldEvm = (u) => u && u.state !== 1 && evmNowS != null && Number(u.expiry) + DAY < evmNowS;
    // Swaps recovered by an earlier pass are looked at again (each lock once, by its id): a pass that
    // saw only the decoy must not hide the real lock from the next one.
    const known = new Set(Object.values(mine).filter((e) => !e.recovered).map((e) => e.request?.hashLock).filter(Boolean));
    const base = { escrow, evmChainId: config.evm.chainId };
    const add = (h, e, what) => {
      const id = `recovered-${h}-${strip0x(String(e.userLock))}`; // whole ids: a prefix can be ground to collide
      if (mine[id]) return;
      mine[id] = { ...e, request: { ...base, ...e.request, id, hashLock: h }, commit: {}, quotedAt: nowS(), lockSeen: true, recovered: true, posted: true };
      usedHashLocks.add(h);
      log(`recovered ${what} the state file did not know: hash lock ${h.slice(0, 10)}, lock ${String(e.userLock).slice(0, 10)}`);
    };
    // Every relay is asked; null only when every relay that answered says "not found".
    const lockAll = async (id) => {
      const rs = await Promise.allSettled(apis.map((a) => a.lock(id)));
      const ok = rs.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
      if (!ok.length && rs.some((r) => r.status === "rejected")) complete = false;
      return ok;
    };
    // purchases: ROOT locks in the journal, against the user's escrow lock named on the same line
    // (lines written before the user's lock was journaled: every open escrow lock for us with that
    // hash lock). A ROOT lock no relay shows yet may still be in a mempool: followed until it lands.
    const lines = journalLines();
    let theirs = null;
    const theirLocks = async () => (theirs ??= await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { recipient: evm.account.address }, fromBlock: BigInt(config.evm.fromBlock ?? 0) }));
    for (const [h, lockId, named] of lines.filter((x) => x[0] !== "sell" && x.length >= 2).reverse()) {
      if (!h || !lockId || known.has(h) || closedForGood.has(lockId)) continue;
      await pace();
      if (!running) return false; // stopped: a pass never writes after stop()
      const rs = await Promise.allSettled(apis.map((a) => a.lock(lockId)));
      const answeredAll = !rs.some((r) => r.status === "rejected");
      if (!answeredAll) complete = false;
      const reads = rs.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value).filter((l) => l.sender === iceKey.address && strip0x(l.hashLock) === h);
      if (reads.length && reads.every((l) => l.state === "refunded")) {
        if (answeredAll && reads.length === apis.length && reads.every(oldClosedIce)) closeForGood(lockId);
        continue;
      }
      const full = reads.find((l) => l.state === "claimed") ?? reads.find((l) => l.state === "open") ?? null;
      const cands = (await theirLocks()).filter((x) => (named ? strip0x(x.args.lockId) === named : strip0x(x.args.hashLock) === h));
      const follow = (ul, what) => add(h, {
        request: { side: "buy", rootAmount: full ? full.amount.toString() : "0", userIce: full?.recipient ?? null, userEvm: ul.args.sender, token: ul.args.token },
        quote: { tokenAmount: ul.args.amount.toString(), resolverIce: iceKey.address, resolverEvm: evm.account.address, validUntil: 0 },
        userLock: strip0x(ul.args.lockId), myLock: lockId, onChain: !!full,
      }, what);
      let followed = false;
      const views = [];
      for (const ul of cands) {
        const u = await readEvmLock(evm.pub, escrow, ul.args.lockId);
        views.push(u);
        if (!u || u.state !== 1) continue; // already claimed (by us) or refunded: nothing left to claim
        follow(ul, full ? "a purchase" : "a purchase whose ROOT lock is not on chain yet");
        followed = true;
      }
      // Nothing left to claim (the user took its own lock back, which its expiry allows only after
      // ours), but our ROOT lock is still open: it is followed for its refund at expiry.
      if (!followed && full?.state === "open" && cands.length) follow(cands[0], "a purchase whose ROOT lock only needs our refund");
      else if (!followed && answeredAll && reads.length === apis.length && reads.every(oldClosedIce) && views.every(oldEvm)) closeForGood(lockId);
    }
    // sales: our escrow locks, against the user's ROOT lock named in the journal (escrow locks made
    // before sales were journaled: every open ROOT lock for us with that hash lock, from the listing)
    const sold = new Map();
    for (const [t, h, id] of lines) if (t === "sell" && h && id) sold.set(h, [...new Set([...(sold.get(h) ?? []), id])]);
    const ours = await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address }, fromBlock: BigInt(config.evm.fromBlock ?? 0) });
    let byHash = null; // hash lock -> open incoming lock ids, from every relay (a lock listed without its hash lock is read)
    let listsComplete = true;
    for (const x of ours.slice().reverse()) {
      const h = strip0x(x.args.hashLock);
      const ourId = strip0x(x.args.lockId);
      if (known.has(h) || closedForGood.has(ourId)) continue;
      await pace();
      if (!running) return false;
      const l = await readEvmLock(evm.pub, escrow, x.args.lockId);
      if (!l || l.state === 3) {
        if (oldEvm(l)) closeForGood(ourId);
        continue;
      }
      let ids = sold.get(h);
      const fromJournal = !!ids;
      if (!ids) {
        if (!byHash) {
          byHash = new Map();
          const lists = await Promise.allSettled(apis.map((a) => a.incomingHashLocks(iceKey.address)));
          if (lists.some((r) => r.status === "rejected")) complete = listsComplete = false;
          const lid = new Map();
          for (const r of lists) if (r.status === "fulfilled") for (const il of r.value) lid.set(il.lock_id, il.hash_lock ?? il.hashLock ?? null);
          for (const [id, hl] of lid) {
            let hh = hl == null ? null : strip0x(hl);
            if (hh == null) hh = strip0x((await lockAll(id))[0]?.hashLock ?? "");
            if (!byHash.has(hh)) byHash.set(hh, []);
            byHash.get(hh).push(id);
          }
        }
        ids = byHash.get(h) ?? [];
      }
      let followed = false;
      for (const id of ids) {
        const full = (await lockAll(id)).find((r) => r.state === "open" && strip0x(r.hashLock) === h && r.recipient === iceKey.address);
        if (!full) continue;
        add(h, {
          request: { side: "sell", rootAmount: full.amount.toString(), userIce: full.sender, userEvm: x.args.recipient, token: x.args.token },
          quote: { tokenAmount: x.args.amount.toString(), resolverIce: iceKey.address, resolverEvm: evm.account.address, validUntil: 0 },
          userLock: id, lockTx: x.transactionHash, myLock: strip0x(x.args.lockId),
        }, "a sale");
        followed = true;
      }
      // Our tokens still locked past their expiry and no open ROOT lock to claim (the user took it
      // back): the user can no longer claim ours, so no secret can come from it; it is followed for
      // its refund alone.
      if (!followed && l.state === 2 && (fromJournal || listsComplete) && oldEvm(l)) closeForGood(ourId); // paid long ago, no ROOT lock left open
      if (!followed && l.state === 1 && (await evmNow(evm.pub)) >= Number(l.expiry)) {
        add(h, {
          request: { side: "sell", rootAmount: "0", userIce: "", userEvm: x.args.recipient, token: x.args.token },
          quote: { tokenAmount: x.args.amount.toString(), resolverIce: iceKey.address, resolverEvm: evm.account.address, validUntil: 0 },
          userLock: `none-${strip0x(x.args.lockId)}`, lockTx: x.transactionHash, myLock: strip0x(x.args.lockId),
        }, "a sale whose token lock only needs our refund");
      }
    }
    if (running) save();
    return complete;
  }
  // The recovery runs beside the loop, one pass at a time, at a bounded pace (see pace): it never
  // runs before the steps of a tick, so claims and refunds never wait for it. A pass that could not
  // read everything (one relay down keeps it so for as long as it is down) is tried again after
  // recoveryRetryMs; one that failed on an error, at the next tick.
  let recoveryDone = false;
  let watchedFrom = null; // our own escrow locks are watched from here on, once a pass is complete
  let recovering = null;
  let retryAt = 0;
  const recover = () => {
    if (recoveryDone) return Promise.resolve();
    if (recovering) return recovering;
    if (Date.now() < retryAt) return Promise.resolve();
    recovering = (async () => {
      try {
        const at = await evm.pub.getBlockNumber();
        const done = await recoverFromChain();
        if (done) watchedFrom = at;
        recoveryDone = done;
        if (!done) {
          retryAt = Date.now() + (config.recoveryRetryMs ?? 15_000);
          log("recovering swaps from the journal and the chains: a read failed, trying again shortly");
        }
      } catch (err) {
        log(`recovering swaps from the journal and the chains: ${err.message} (trying again on the next pass)`);
      } finally {
        recovering = null;
      }
    })();
    return recovering;
  };

  // An escrow lock of ours can reach the chain after the pass that would have found it (it waited in
  // a mempool while the state was restored): our own Locked events since the last complete pass are
  // read on every tick (one request, the last 64 blocks again for reorganizations), and a hash lock
  // the state does not know runs the recovery again.
  async function watchOwnLocks() {
    if (watchedFrom == null) return;
    // A few blocks behind the tip: public endpoints are load-balanced, and a backend a block or two
    // behind refuses a range that ends past its own head ("invalid parameters").
    const tipB = (await evm.pub.getBlockNumber()) - 3n;
    if (tipB <= watchedFrom) return;
    const from = watchedFrom > 64n ? watchedFrom - 64n : 0n;
    const evs = await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address }, fromBlock: from > BigInt(config.evm.fromBlock ?? 0) ? from : BigInt(config.evm.fromBlock ?? 0), toBlock: tipB });
    const knownH = new Set(Object.values(mine).map((e) => e.request?.hashLock).filter(Boolean));
    if (evs.some((x) => !knownH.has(strip0x(x.args.hashLock)))) {
      log("a lock of ours that the state file does not know reached the chain: recovering again");
      recoveryDone = false;
    } else watchedFrom = tipB;
  }

  // ------------------------------------------------------------ the loop

  let running = true;
  let lastAnnounce = 0;
  async function tick() {
    try {
      await tickInner();
    } catch (err) {
      log(`tick: ${err.message}`); // never let one bad step end the loop
    }
  }
  async function tickInner() {
    reloadLists();
    await fetchLists();
    if (!recoveryDone) recover(); // beside the loop, never awaited here
    else await watchOwnLocks().catch((err) => log(`watching our own locks (retried next tick): ${String(err.shortMessage ?? err.message).split("\n")[0]}`));
    if (Date.now() - lastAnnounce > (config.announceEverySeconds ?? 300) * 1000) {
      lastAnnounce = Date.now();
      await announce().catch((err) => log(`announce: ${err.message}`));
    }
    // Swaps that hold money of ours and wait for a claim or a refund come first, then the rest; at
    // most `tickConcurrency` at a time, each step bounded, so one slow swap never holds the others.
    const urgent = (e) => (e.myLock || e.lockTx ? 0 : e.userLock ? 1 : 2);
    const queue = Object.values(mine).filter((e) => !e.done).sort((a, b) => urgent(a) - urgent(b));
    const limit = config.tickConcurrency ?? 4;
    const stepMs = config.stepTimeoutMs ?? 60_000;
    await Promise.all(Array.from({ length: limit }, async () => {
      for (let e; (e = queue.shift()); ) await Promise.race([step(e), new Promise((r) => setTimeout(r, stepMs).unref?.())]);
    }));
    save();
  }
  // A step cut off by stepTimeoutMs keeps running: the swap is not started again until it ends, or
  // two runs could both pass the checks before either lock is sent and lock twice.
  const inFlight = new Set();
  const stepStarted = new Map(); // swap id -> when its current step started (a slow step re-checks before locking)
  async function step(e) {
    const key = e.request?.id;
    if (inFlight.has(key)) return;
    inFlight.add(key);
    stepStarted.set(key, Date.now());
    try {
      await stepOnce(e);
    } finally {
      inFlight.delete(key);
    }
  }
  async function stepOnce(e) {
    {
      if (e.done) return;
      const o = { ...orderOf(e.request, e.quote) };
      try {
        if (!e.userLock) {
          if (nowS() > e.quote.validUntil + timing.orderLockWindowSeconds) {
            // A state restored from a copy made before the TAKE: the swap may have gone on, with a
            // lock of ours already out. Only then is the user's lock looked for (a lock made after
            // the quote ended is never funded: this adopts our own earlier lock, nothing else).
            const ours = o.side === "buy"
              ? journaled(o.hashLock).length > 0
              : (await evm.pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: "Locked", args: { sender: evm.account.address, recipient: o.userEvm }, fromBlock: BigInt(config.evm.fromBlock ?? 0) })).some((x) => strip0x(x.args.hashLock) === o.hashLock);
            const found = ours ? await findUserLock(e) : null;
            if (!found) {
              e.released = true;
              e.done = true;
              return;
            }
            e.userLock = found;
            log(`${o.side} ${o.id.slice(0, 8)}: found the user's lock on chain after the quote ended, ${found.slice(0, 10)}`);
          }
          if (!e.userLock) {
            // Look on chain at most every 30 s per open quote: each look costs relay requests.
            if (Date.now() - (e.lastLook ?? 0) < 30_000) return;
            e.lastLook = Date.now();
            const found = await findUserLock(e);
            if (found) {
              e.userLock = found;
              log(`${o.side} ${o.id.slice(0, 8)}: found the user's lock on chain, ${found.slice(0, 10)}`);
            } else return;
          }
        }
        // A take that names a lock which never shows up (or a lock id made up) frees its inventory
        // once the lock could no longer be honoured.
        if (!e.lockSeen && !e.lockTx && !e.myLock && nowS() > e.quote.validUntil + timing.orderLockWindowSeconds + (config.lockSeenGraceSeconds ?? 600) && !(o.side === "sell" ? await iceLockAny(e.userLock).catch(() => null) : await readEvmLock(evm.pub, escrow, with0x(e.userLock)).then((x) => x && x.state !== 0).catch(() => false))) {
          e.released = true;
          e.done = true;
          log(`${o.side} ${o.id.slice(0, 8)}: the taken lock never appeared; released`);
          return;
        }
        if (o.side === "sell") await handleSell(o, e);
        else await handleBuy(o, e);
        if (e.claimConfirmed || e.refundConfirmed || String(e.claimTx ?? "").startsWith("already")) e.done = true;
      } catch (err) {
        log(`swap ${o.id.slice(0, 8)}: ${err.message}`);
      }
    }
  }

  // The escrow's largest amount per lock, per token: fixed at its deployment. A market it does not
  // accept is a configuration error.
  const caps = new Map();
  for (const m of config.markets) {
    const cap = await evm.pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "maxLockAmount", args: [m.token] });
    if (cap === 0n) throw new Error(`the escrow does not accept ${m.symbol} (${m.token})`);
    caps.set(m.token.toLowerCase(), cap);
    await ensureAllowance(evm, m.token, escrow, 2n ** 255n); // once: the escrow may pull this resolver's tokens for its own locks
  }
  // At start the first pass is given a little time (a short history is read before the first tick),
  // then it goes on beside the loop.
  await Promise.race([recover(), new Promise((r) => setTimeout(r, config.startRecoveryWaitMs ?? 20_000).unref?.())]);
  await pool.ready();
  const since = nowS() - 120; // requests from before a restart are not answered: their users moved on
  const closeReq = pool.subscribe([{ kinds: [KIND.REQUEST], "#t": [marketTag(market)], since }], (ev) => onRequest(ev).catch((err) => log(`request: ${err.message}`)));
  const closeTake = pool.subscribe([{ kinds: [KIND.TAKE], "#p": [boardKey], since }], onTake);
  log(`resolver ${evm.account.address} / ${iceKey.address} on chain ${config.evm.chainId}, board key ${boardKey.slice(0, 12)}…, relays ${pool.urls.join(", ")}`);
  (async () => {
    while (running) {
      await tick();
      await new Promise((r) => setTimeout(r, config.pollMs ?? 4000));
    }
  })();
  held.started = true;
  return {
    stop: () => {
      running = false;
      closeReq();
      closeTake();
      pool.close();
      core.close();
      try {
        closeSync(lockFd);
        unlinkSync(lockFile);
      } catch {
        /* already gone */
      }
    },
    iceAddress: iceKey.address, evmAddress: evm.account.address, boardKey, tick, state: mine,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(readFileSync(process.argv[2] ?? "config/resolver.json", "utf8"));
  startResolver(config).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
