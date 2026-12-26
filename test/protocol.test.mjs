// The checks each party makes before it moves money.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TIMING as T, formatUnits, parseUnits, quoteAmount, quoteMessage, announceMessage, checkRequestShape, checkQuoteAgainst, orderOf,
  resolverChecksUserIceLock, resolverChecksUserEvmLock, userChecksResolverEvmLock, userChecksResolverIceLock,
} from "../src/protocol.mjs";
// A tip may be up to maxStaleSeconds (120 s) old: the checks count it that many blocks higher.
const STALE = Math.ceil(120 / 8);

const H = "ab".repeat(32);
const ZERO = "0".repeat(64);
const order = {
  rootAmount: (100n * 10n ** 18n).toString(), tokenAmount: "25000000",
  hashLock: H, token: "0x1111111111111111111111111111111111111111",
  userIce: "tice1user", userEvm: "0x2222222222222222222222222222222222222222",
  resolverIce: "tice1resolver", resolverEvm: "0x3333333333333333333333333333333333333333",
};

const iceLock = (over = {}) => ({
  kind: "htlc", state: "open", assetId: ZERO, amount: 100n * 10n ** 18n, hashLock: H, createdHeight: 100, expiryHeight: 100 + T.iceLongBlocks,
  sender: order.userIce, recipient: order.resolverIce, ...over,
});
const tip = { height: 120, finalizedHeight: 110 };

test("amounts: quote rounding and decimal parsing", () => {
  assert.equal(quoteAmount(10n ** 18n, 250000n), 250000n);
  assert.equal(quoteAmount(1n, 250000n), 0n); // dust rounds down, never up
  assert.equal(parseUnits("1.5", 6), 1500000n);
  assert.throws(() => parseUnits("1.1234567", 6));
  assert.throws(() => parseUnits("-1", 6));
  assert.equal(formatUnits(1500000n, 6), "1.5");
  assert.equal(formatUnits(10n ** 18n, 18), "1");
});

test("sell: the resolver locks only against a final, matching, long enough ROOT lock", () => {
  const base = { order, tip, nowSeconds: 1000 };
  assert.equal(resolverChecksUserIceLock({ ...base, lock: iceLock() }).ok, true);
  assert.equal(resolverChecksUserIceLock({ ...base, lock: iceLock() }).evmExpiry, 1000 + T.evmShortSeconds);
  const bad = (over, tipOver) => resolverChecksUserIceLock({ ...base, lock: iceLock(over), tip: { ...tip, ...tipOver } });
  assert.match(bad({ state: "claimed" }).reason, /claimed/);
  assert.match(bad({ assetId: "11".repeat(32) }).reason, /not ROOT/);
  assert.match(bad({ recipient: "tice1other" }).reason, /not for this resolver/);
  assert.match(bad({ sender: "tice1other" }).reason, /not from/);
  assert.match(bad({ amount: 99n * 10n ** 18n }).reason, /amount/);
  assert.match(bad({ hashLock: "cd".repeat(32) }).reason, /hash lock/);
  assert.match(bad({}, { finalizedHeight: 99 }).reason, /not final/);
  assert.match(bad({}, { finalizedHeight: null }).reason, /not final/);
  // too close to expiry: the resolver keeps its safety window
  assert.match(bad({ expiryHeight: tip.height + STALE + Math.floor((T.evmShortSeconds + T.safetySeconds) / T.blockSeconds) - 1 }).reason, /too soon/);
  assert.equal(bad({ expiryHeight: tip.height + STALE + (T.evmShortSeconds + T.safetySeconds) / T.blockSeconds }).ok, true);
});

const evmLock = (over = {}) => ({
  state: 1, sender: order.resolverEvm, recipient: order.userEvm, token: order.token, hashLock: `0x${H}`,
  amount: 25000000n, expiry: 10_000, ...over,
});

test("sell: the user reveals only against a matching lock with time left", () => {
  const base = { order, nowSeconds: 10_000 - T.evmShortSeconds, confirmations: 3 };
  assert.equal(userChecksResolverEvmLock({ ...base, evmLock: evmLock() }).ok, true);
  const bad = (over, b = {}) => userChecksResolverEvmLock({ ...base, ...b, evmLock: evmLock(over) });
  assert.match(bad({ state: 2 }).reason, /not open/);
  assert.match(bad({ recipient: order.resolverEvm }).reason, /not for you/);
  assert.match(bad({ sender: order.userEvm }).reason, /not from the resolver/);
  assert.match(bad({ token: order.resolverEvm }).reason, /token/);
  assert.match(bad({ amount: 24999999n }).reason, /less than/);
  assert.match(bad({}, { confirmations: 1 }).reason, /confirmations/);
  assert.match(bad({}, { nowSeconds: 10_000 - T.revealMarginSeconds + 1 }).reason, /too little time/);
  // upper-case addresses are the same addresses
  assert.equal(bad({ recipient: order.userEvm.toUpperCase().replace("0X", "0x") }).ok, true);
});

test("buy: the resolver locks ROOT only against a matching token lock with room for its own", () => {
  const iceTip = { height: 500, finalizedHeight: 490 };
  const lock = evmLock({ sender: order.userEvm, recipient: order.resolverEvm, expiry: 100_000 });
  const base = { order, iceTip, confirmations: 3, nowSeconds: 100_000 - T.evmLongSeconds };
  const good = resolverChecksUserEvmLock({ ...base, evmLock: lock });
  assert.equal(good.ok, true);
  assert.equal(good.iceExpiryHeight, 500 + T.iceShortBlocks);
  assert.match(resolverChecksUserEvmLock({ ...base, evmLock: { ...lock, recipient: order.userEvm } }).reason, /not for this resolver/);
  const tooLate = 100_000 - (T.iceShortBlocks * T.blockSeconds + T.safetySeconds) + 1;
  assert.match(resolverChecksUserEvmLock({ ...base, nowSeconds: tooLate, evmLock: lock }).reason, /too soon/);
});

test("buy: the user claims only a final, matching ROOT lock with time left", () => {
  const lock = iceLock({ sender: order.resolverIce, recipient: order.userIce, expiryHeight: 110 + T.iceShortBlocks });
  assert.equal(userChecksResolverIceLock({ order, lock, tip }).ok, true);
  assert.match(userChecksResolverIceLock({ order, lock: { ...lock, recipient: "tice1x" }, tip }).reason, /not for you/);
  assert.match(userChecksResolverIceLock({ order, lock: { ...lock, createdHeight: 111 }, tip }).reason, /not final/);
  assert.match(userChecksResolverIceLock({ order, lock: { ...lock, expiryHeight: tip.height + STALE + T.finalityMarginBlocks - 1 }, tip }).reason, /too little time/);
  assert.equal(userChecksResolverIceLock({ order, lock: { ...lock, expiryHeight: tip.height + STALE + T.finalityMarginBlocks }, tip }).ok, true);
  // a finality lag does not shrink the margin: it counts from the tip
  assert.match(userChecksResolverIceLock({ order, lock: { ...lock, expiryHeight: tip.height + T.finalityMarginBlocks - 1 }, tip: { height: tip.height, finalizedHeight: 100 } }).reason, /too little time|not final/);
});

const ICE = (c) => `tice1${c.repeat(58)}`;
const request = {
  id: "ef".repeat(32), side: "sell", rootAmount: "100", userIce: ICE("u"), userEvm: "0x2222222222222222222222222222222222222222",
  token: "0x1111111111111111111111111111111111111111", escrow: "0x4444444444444444444444444444444444444444", evmChainId: 1, hashLock: H, expiresAt: 2_000_000_000,
};

test("requests and quotes: the signed text names every term, and mismatched terms are refused", () => {
  assert.deepEqual(checkRequestShape(request, "tice"), []);
  assert.deepEqual(checkRequestShape({ ...request, side: "both", rootAmount: "0", hashLock: "x" }, "tice"), ["side", "rootAmount", "hashLock"]);
  assert.deepEqual(checkRequestShape({ ...request, userIce: "ice1" + "u".repeat(58) }, "tice"), ["userIce"]);
  const q = {
    requestId: request.id, side: "sell", rootAmount: "100", userIce: request.userIce, userEvm: request.userEvm, hashLock: H,
    token: request.token, escrow: request.escrow, evmChainId: 1, resolverEvm: order.resolverEvm, resolverIce: ICE("r"), tokenAmount: "25", validUntil: 5,
  };
  assert.deepEqual(checkQuoteAgainst(q, request, "tice"), []);
  assert.deepEqual(checkQuoteAgainst({ ...q, rootAmount: "99" }, request, "tice"), ["rootAmount"]);
  assert.deepEqual(checkQuoteAgainst({ ...q, hashLock: "cd".repeat(32) }, request, "tice"), ["hashLock"]);
  assert.deepEqual(checkQuoteAgainst({ ...q, userEvm: order.resolverEvm }, request, "tice"), ["userEvm"]);
  assert.deepEqual(checkQuoteAgainst({ ...q, resolverEvm: request.userEvm }, request, "tice"), ["self"]); // a quote to oneself
  assert.deepEqual(checkQuoteAgainst({ ...q, token: request.escrow }, request, "tice"), ["token"]);
  assert.deepEqual(checkQuoteAgainst({ ...q, tokenAmount: "0" }, request, "tice"), ["tokenAmount"]);
  // upper-case EVM addresses are the same addresses
  assert.deepEqual(checkQuoteAgainst({ ...q, userEvm: request.userEvm.toUpperCase().replace("0X", "0x") }, request, "tice"), []);
  const text = quoteMessage(q);
  for (const part of [`request:${request.id}`, "side:sell", `resolverIce:${ICE("r")}`, "root:100", "tokenAmount:25", `hash:${H}`, "validUntil:5", "chain:1"]) assert.ok(text.includes(part), part);
  const a = announceMessage({ evm: order.resolverEvm, ice: ICE("r"), boardKey: "aa".repeat(32), evmChainId: 1, escrow: request.escrow, iceGenesis: "bb".repeat(32), validUntil: 9 });
  for (const part of ["announce", `board:${"aa".repeat(32)}`, "validUntil:9"]) assert.ok(a.includes(part), part);
  const o = orderOf(request, q);
  assert.equal(o.resolverIce, ICE("r"));
  assert.equal(o.tokenAmount, "25");
  assert.equal(o.id, request.id);
});

test("timing: the default windows leave every party its margin on the public test network", () => {
  // sell: the user's ROOT lock outlives the resolver's token lock by more than the safety window
  assert.ok(T.iceLongBlocks * T.blockSeconds - T.evmShortSeconds >= T.safetySeconds);
  // buy: the user's token lock outlives the resolver's ROOT lock by more than the safety window
  assert.ok(T.evmLongSeconds - T.iceShortBlocks * T.blockSeconds >= T.safetySeconds);
  // the shorter IceRoot lock respects the test network's 900-block minimum
  assert.ok(T.iceShortBlocks >= 900);
  // the escrow refuses locks shorter than 30 minutes
  assert.ok(T.evmShortSeconds >= 1800);
  // the user's claim margin on IceRoot is at most a third of the resolver's ROOT lock
  assert.ok(T.finalityMarginBlocks * 3 <= T.iceShortBlocks);
  // buy: the user's token lock outlasts the ROOT lock even with IceRoot 1.5x slow and a 4 h stall,
  // with an hour to spare for the user's lock to get its confirmations
  assert.ok(T.evmLongSeconds - 3600 >= T.iceShortBlocks * T.blockSeconds * T.blockRateFactor + T.safetySeconds + T.stallSeconds);
});
