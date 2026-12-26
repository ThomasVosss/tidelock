// FINDING B (High, under the stated collusion model): on a BUY the user reveals the secret by
// CLAIMING the resolver's ROOT lock on IceRoot. The gate (userChecksResolverIceLock) reads the lock
// through m.iceLock = readLockAgreed(ALL configured relays). Unlike the SELL side, there is NO
// independent cross-check (no "wallet's own node" equivalent): the lock is confirmed by the same
// relays that will then RECEIVE the claim (keySigner.claim -> submitAll -> every relay). So if every
// IceRoot relay the victim configured is the attacker's -- exactly the collusion the brief posits,
// and the only thing the README offers against it is "two INDEPENDENT relays" -- the relays agree on
// a fabricated ROOT lock that was never funded, the client reveals the secret straight to the
// attacker, and the attacker claims the user's real EVM token lock. The user loses the tokens.
//
// This models the keySigner path (allowTestKey). The manual/desktop-wallet path happens to be saved
// only because that wallet talks to the user's OWN node -- an undocumented security dependency that
// the automated path does not have. The fix is to give the BUY reveal the same mandatory independent
// confirmation the SELL reveal was supposed to get, and to never rely solely on relays that also
// receive the claim.
//
// Run: node --test audit3/apt/poc-buy-reveal-relay-collusion.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance } from "../../src/client/swap.mjs";
import { strip0x } from "../../src/protocol.mjs";
import { hashLockOf, evmAddr, nowS, DEFAULT } from "./_lib.mjs";

const secret = "c3".repeat(32);

function buyRecord() {
  const request = {
    id: "req2", side: "buy", rootAmount: (200n * 10n ** 18n).toString(),
    token: evmAddr("cc"), escrow: evmAddr("ee"), evmChainId: 31337,
    hashLock: hashLockOf(secret), userIce: "tice1user", userEvm: evmAddr("b0"),
  };
  const quote = {
    requestId: "req2", side: "buy", tokenAmount: (52n * 10n ** 6n).toString(),
    resolverIce: "tice1resolver", resolverEvm: evmAddr("a0"),
    userIce: request.userIce, userEvm: request.userEvm, token: request.token,
    escrow: request.escrow, evmChainId: 31337, rootAmount: request.rootAmount,
    hashLock: request.hashLock, validUntil: nowS() + 300,
  };
  return {
    v: 1, id: "req2", side: "buy", state: "resolver_locked", secret,
    request, quote, userLock: "33".repeat(32),
    resolverLock: "44".repeat(32), resolverLockChecked: true,
    claimTx: null, notes: [], secretOut: false,
  };
}

test("BUY: colluding relays agree on a ROOT lock that was never funded; the client reveals the secret to them", async () => {
  const rec = buyRecord();
  // Every configured relay is the attacker's: they all return the SAME fabricated resolver ROOT lock,
  // so readLockAgreed is satisfied (agreement between attacker and attacker proves nothing).
  const tip = { height: 1000, lowHeight: 1000, finalizedHeight: 900 };
  const fabricated = {
    kind: "htlc", state: "open", assetId: "0".repeat(64),
    recipient: rec.request.userIce, sender: rec.quote.resolverIce,
    amount: BigInt(rec.request.rootAmount), hashLock: rec.request.hashLock,
    createdHeight: 800, expiryHeight: tip.height + DEFAULT.finalityMarginBlocks + 50, expiryFinal: false,
  };
  // The user's own EVM token lock really is open (the user funded it).
  const userEvmLock = { state: 1n, sender: rec.quote.userEvm, recipient: rec.quote.resolverEvm, token: rec.request.token, amount: BigInt(rec.quote.tokenAmount), hashLock: `0x${rec.request.hashLock}`, expiry: BigInt(nowS() + DEFAULT.evmLongSeconds) };
  const evmPub = {
    async readContract({ functionName }) { return functionName === "getLock" ? userEvmLock : `0x${"0".repeat(64)}`; },
    async getContractEvents() { return []; },
    async getBlock() { return { timestamp: BigInt(nowS()) }; },
    async getBlockNumber() { return 100n; },
  };
  const m = {
    market: { escrow: evmAddr("ee") }, timing: DEFAULT, minConfirmations: 1, fromBlock: 0, evmPub,
    iceLock: async () => fabricated, iceStatus: async () => tip,
    iceLockAny: async () => fabricated, iceStatusAny: async () => tip,
  };

  // keySigner.claim would submitAll(signed-bytes) to every relay -> the attacker. We capture the leak.
  const leaked = [];
  const iceSigner = { claim: async ({ lockId, secret }) => { leaked.push({ lockId, secret }); return "icetx"; } };

  await advance(m, rec, { iceSigner });

  assert.equal(leaked.length, 1, "the client signed and submitted a ROOT claim");
  assert.equal(strip0x(leaked[0].secret), secret, "the secret was handed to the (attacker-run) relays");
  assert.equal(rec.secretOut, true, "the client treats the secret as public");
  console.log("  secret submitted to the colluding relays:", leaked[0].secret);
  console.log("  no real ROOT lock exists; the attacker now claims the user's real", BigInt(rec.quote.tokenAmount) / 10n ** 6n, "USDC token lock");
});
