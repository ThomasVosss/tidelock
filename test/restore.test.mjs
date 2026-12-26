// Restoring from a backup file: the file is untrusted, so every forged, tampered or mismatched
// backup must be refused, and a good one must come back as a clean record that starts from the
// user's lock as found on chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { checkKeyBackup, checkSwapBackup, readBackup } from "../src/client/restore.mjs";
import { quoteMessage } from "../src/protocol.mjs";

const ICE = (c) => `tice1${c.repeat(58)}`;
const sha = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const SECRET = "11".repeat(32);
const HASH = sha(SECRET);
const ESCROW = "0x" + "e1".repeat(20);
const ETH = "0x0000000000000000000000000000000000000000";
const USER_EVM = "0x" + "a1".repeat(20);
const RESOLVER = privateKeyToAccount("0x" + "42".repeat(32));
const RES_EVM = RESOLVER.address;
const GEN = "c3".repeat(32);
const LOCK = "d4".repeat(32);
const ID = "0f".repeat(32);
const tokens = [{ address: ETH, symbol: "ETH", decimals: 18 }];

// The resolver signs the quote's terms as taken; `over.quote` changes the file after signing (a forgery).
async function swapFile(over = {}, side = "sell") {
  const request = { id: ID, side, rootAmount: "5000000000000000000", userIce: ICE("q"), userEvm: USER_EVM, token: ETH, escrow: ESCROW, evmChainId: 11155111, iceGenesis: GEN, hashLock: HASH, ...(over.request ?? {}) };
  const base = { tokenAmount: "490000000000000", resolverIce: ICE("p"), resolverEvm: RES_EVM, validUntil: 1767000000 };
  const terms = { requestId: ID, side, resolverEvm: base.resolverEvm, resolverIce: base.resolverIce, userEvm: request.userEvm, userIce: request.userIce, evmChainId: request.evmChainId, escrow: request.escrow, token: request.token, rootAmount: request.rootAmount, tokenAmount: base.tokenAmount, hashLock: request.hashLock, validUntil: base.validUntil };
  const sig = await RESOLVER.signMessage({ message: quoteMessage(terms) });
  const quote = { ...base, sig, ...(over.quote ?? {}) };
  const swap = { v: 1, id: ID, side, secret: SECRET, request, quote, userLock: LOCK, iceMode: "key", state: "resolver_locked", resolverLock: "ee".repeat(32), claimTx: null, ...(over.swap ?? {}) };
  return { warning: "keep private", network: over.network ?? "Test · Sepolia", swap };
}

function market({ iceLock, evmLock } = {}) {
  return {
    hrp: "tice",
    market: { escrow: ESCROW, evmChainId: 11155111, iceGenesis: GEN },
    iceLock: async () => (iceLock === undefined ? { kind: "htlc", sender: ICE("q"), recipient: ICE("p"), amount: 5000000000000000000n, hashLock: HASH, expiryHeight: 160000 } : iceLock),
    evmPub: { readContract: async () => evmLock ?? { sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: 490000000000000n, hashLock: "0x" + HASH, expiry: 1800000000n, state: 1 } },
  };
}
const opts = (m, extra = {}) => ({ m, tokens, network: "Test · Sepolia", existing: {}, testKeyAddress: ICE("q"), ...extra });
const refuses = (p, re) => assert.rejects(p, re);

test("readBackup: tells a swap from a key, refuses anything else", async () => {
  assert.equal(readBackup(JSON.stringify(await swapFile())).kind, "swap");
  assert.equal(readBackup(JSON.stringify({ network: "x", address: ICE("q"), seed: "00".repeat(32) })).kind, "key");
  for (const bad of ["not json", "[]", "null", "{}", JSON.stringify({ seed: 1 }), "x".repeat(300_000)]) assert.throws(() => readBackup(bad), /cannot be restored/);
});

test("a good sale backup comes back clean, from the user's lock, with the chain's expiry", async () => {
  const { rec, summary } = await checkSwapBackup(await swapFile(), opts(market()));
  assert.equal(rec.state, "user_locked");
  assert.equal(rec.resolverLock, null); // never taken from the file
  assert.equal(rec.claimTx, null);
  assert.equal(rec.iceExpiryHeight, 160000); // from the chain, not the file
  assert.equal(rec.secret, SECRET);
  assert.equal(summary.resolverEvm, RES_EVM);
});

test("a good purchase backup is checked against the Ethereum lock", async () => {
  const { rec } = await checkSwapBackup(await swapFile({}, "buy"), opts(market()));
  assert.equal(rec.evmExpiry, 1800000000);
});

test("the secret must match the hash lock", async () => {
  await refuses(checkSwapBackup(await swapFile({ swap: { secret: "22".repeat(32) } }), opts(market())), /secret does not match/);
});

test("another network, escrow, chain or token is refused", async () => {
  await refuses(checkSwapBackup(await swapFile({ network: "Mainnet" }), opts(market())), /network/);
  await refuses(checkSwapBackup(await swapFile({ request: { escrow: "0x" + "99".repeat(20) } }), opts(market())), /another escrow/);
  await refuses(checkSwapBackup(await swapFile({ request: { evmChainId: 1 } }), opts(market())), /another escrow/);
  await refuses(checkSwapBackup(await swapFile({ request: { token: "0x" + "77".repeat(20) } }), opts(market())), /token/);
});

test("a swap with no lock yet is refused: restoring it could only lead to a new lock", async () => {
  await refuses(checkSwapBackup(await swapFile({ swap: { userLock: null } }), opts(market())), /no lock of yours/);
});

test("a lock that is not on chain, or on chain with other terms, is refused", async () => {
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: null }))), /not found/);
  const onChain = { kind: "htlc", sender: ICE("q"), recipient: ICE("p"), amount: 5000000000000000000n, hashLock: HASH, expiryHeight: 1 };
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: { ...onChain, sender: ICE("z") } }))), /does not match/);
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: { ...onChain, recipient: ICE("z") } }))), /does not match/);
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: { ...onChain, amount: 1n } }))), /does not match/);
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: { ...onChain, hashLock: "00".repeat(32) } }))), /does not match/);
  await refuses(checkSwapBackup(await swapFile(), opts(market({ iceLock: { ...onChain, kind: "plain" } }))), /does not match/);
  const evm = { sender: USER_EVM, recipient: RES_EVM, token: ETH, amount: 490000000000000n, hashLock: "0x" + HASH, expiry: 1n, state: 1 };
  await refuses(checkSwapBackup(await swapFile({}, "buy"), opts(market({ evmLock: { ...evm, recipient: "0x" + "66".repeat(20) } }))), /does not match/);
  await refuses(checkSwapBackup(await swapFile({}, "buy"), opts(market({ evmLock: { ...evm, sender: "0x" + "66".repeat(20) } }))), /does not match/);
});

test("a forged file naming the attacker as resolver is refused when the lock on chain pays the real one", async () => {
  await refuses(checkSwapBackup(await swapFile({ quote: { resolverIce: ICE("x"), resolverEvm: "0x" + "66".repeat(20) } }), opts(market())), /not signed by its resolver|does not match/);
});

test("the quote must be signed by its resolver over every term", async () => {
  await refuses(checkSwapBackup(await swapFile({ quote: { tokenAmount: "1" } }), opts(market())), /not signed by its resolver/);
  await refuses(checkSwapBackup(await swapFile({ quote: { sig: undefined } }), opts(market())), /no valid signature/);
  await refuses(checkSwapBackup(await swapFile({ quote: { validUntil: 1767000001 } }), opts(market())), /not signed by its resolver/);
});

test("nothing on this device is replaced", async () => {
  await refuses(checkSwapBackup(await swapFile(), opts(market(), { existing: { [ID]: {} } })), /already on this device/);
});

test("a key-mode swap needs its own test key in this browser", async () => {
  await refuses(checkSwapBackup(await swapFile(), opts(market(), { testKeyAddress: null })), /restore that key's backup first/);
  await refuses(checkSwapBackup(await swapFile(), opts(market(), { testKeyAddress: ICE("w") })), /restore that key's backup first/);
});

test("malformed fields are refused before anything is read from the chains", async () => {
  let reads = 0;
  const m = { ...market(), iceLock: async () => { reads++; return null; } };
  for (const over of [{ swap: { id: "zz" } }, { request: { rootAmount: "1e18" } }, { request: { userIce: "<img src=x>" } }, { quote: { resolverEvm: "0x12" } }, { swap: { side: "steal" } }]) {
    await refuses(checkSwapBackup(await swapFile(over), opts(m)), /cannot be restored/);
  }
  assert.equal(reads, 0);
});

test("a key backup must match its address, its network, and never replace another key", () => {
  const derive = (seed) => (seed === "ab".repeat(32) ? ICE("q") : ICE("z"));
  const base = { network: "Test · Sepolia", hrp: "tice", derive };
  assert.equal(checkKeyBackup({ network: "Test · Sepolia", address: ICE("q"), seed: "ab".repeat(32) }, base), "ab".repeat(32));
  assert.throws(() => checkKeyBackup({ network: "Test · Sepolia", address: ICE("q"), seed: "cd".repeat(32) }, base), /does not match its address/);
  assert.throws(() => checkKeyBackup({ network: "Mainnet", address: ICE("q"), seed: "ab".repeat(32) }, base), /network/);
  assert.throws(() => checkKeyBackup({ network: "Test · Sepolia", address: ICE("q"), seed: "xyz" }, base), /malformed/);
  assert.throws(() => checkKeyBackup({ network: "Test · Sepolia", address: ICE("q"), seed: "ab".repeat(32) }, { ...base, current: "ef".repeat(32) }), /already has another test key/);
});
