// PoC: the lock id in the resolver's LOCKED message is pinned as rec.resolverLock without checking
// that the lock belongs to this swap. Pointing it at a lock of strangers:
//   BUY  - at an already-claimed IceRoot lock: the app says "You claimed the ROOT", hides the secret
//          backup (secretStillPrivate false) and never offers the refund of the user's tokens.
//   SELL - at an open EVM lock to someone else: the app stays in "Checking the resolver's lock" and
//          never reaches the ROOT refund, even after the user's lock expired and is final.
// Zero cost to the resolver, honest chains, honest relays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, secretStillPrivate, takeQuote } from "../../src/client/swap.mjs";
import { ESCROW_ABI, readEvmLock } from "../../src/evm.mjs";
import { with0x } from "../../src/protocol.mjs";
import { FakeRelay, RESOLVER, STRANGER, STRANGER_ICE, USER, USER_ICE, RESOLVER_ICE, evmSetup, fakePool, iceLock, jsonRpcAccount, market, randHex, swapRecord } from "./helpers.mjs";

test("BUY: LOCKED naming a foreign claimed ROOT lock fakes 'claimed' and blocks the refund", async () => {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const tip = { height: 5000, finalizedHeight: 4990 };
  const relays = [new FakeRelay("r0", { tip, locks }), new FakeRelay("r1", { tip, locks }), new FakeRelay("r2", { tip, locks })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote, lockedMsg } = swapRecord({ side: "buy", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });
  const userAct = { pub: evm.pub, wallet: evm.wallet(USER), account: jsonRpcAccount(A[USER]) };
  const before = await usdc.read("balanceOf", [A[USER]]);
  await takeQuote(m, rec, quote, { evm: userAct });
  assert.equal(rec.state, "user_locked");

  // Some old, unrelated, already-claimed hash lock between two strangers on IceRoot.
  const foreign = iceLock({ sender: STRANGER_ICE, recipient: RESOLVER_ICE, state: "claimed", hashLock: randHex(), secret: randHex() });
  locks[foreign.lockId] = foreign;
  pool.locked = [lockedMsg(foreign.lockId)];

  let claims = 0;
  const iceSigner = { claim: async () => (claims++, "tx"), refund: async () => "tx" };
  await advance(m, rec, { iceSigner });
  assert.equal(rec.resolverLock, foreign.lockId, "the foreign lock is pinned");
  assert.equal(rec.state, "claimed");
  assert.match(rec.next, /You claimed the ROOT/);
  assert.equal(secretStillPrivate(rec), false, "the app now says the secret is public: backup button hidden");
  assert.equal(claims, 0, "the user never claimed anything: the secret is in fact still private");

  // Hours later the user's own token lock has expired and is refundable on chain...
  await evm.warp(9 * 3600);
  const mine = await readEvmLock(evm.pub, escrow.address, with0x(rec.userLock));
  assert.equal(mine.state, 1);
  await evm.pub.simulateContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "refund", args: [with0x(rec.userLock)], account: A[USER] });

  // ...but the app never gets to its refund step, with or without a wallet.
  await advance(m, rec, { evm: userAct });
  await advance(m, rec, {});
  assert.equal(rec.state, "claimed", `app state: ${rec.state} / ${rec.next}`);
  assert.equal(rec.refundTx, null, "no refund was sent");
  assert.equal(await usdc.read("balanceOf", [A[USER]]), before - BigInt(quote.tokenAmount), "the user's tokens stay in escrow");
});

test("SELL: LOCKED naming a foreign open EVM lock keeps the app from ever refunding the ROOT", async () => {
  const { evm, A, usdc, escrow } = await evmSetup();
  const pool = fakePool();
  const locks = {};
  const tip = { height: 2000, finalizedHeight: 1990 };
  const relays = [new FakeRelay("r0", { tip, locks })];
  const m = market({ pool, evmPub: evm.pub, escrow: escrow.address, relays });
  const { rec, quote, lockedMsg } = swapRecord({ side: "sell", token: usdc.address, escrow: escrow.address, userEvm: A[USER], resolverEvm: A[RESOLVER] });

  // The user's ROOT lock (made by takeQuote through a signer).
  const userLock = iceLock({ sender: USER_ICE, recipient: RESOLVER_ICE, hashLock: rec.request.hashLock, amount: BigInt(rec.request.rootAmount), createdHeight: 1500, expiryHeight: 1500 + 3600 });
  locks[userLock.lockId] = userLock;
  await takeQuote(m, rec, quote, { iceSigner: { lock: async () => userLock.lockId } });
  assert.equal(rec.state, "user_locked");

  // The resolver opens a lock for a third party (it can refund it itself after 7 days, or never) and
  // names it in its LOCKED message. Any other open lock in the escrow would do as well.
  const now = Number((await evm.pub.getBlock()).timestamp);
  const h = await evm.wallet(RESOLVER).writeContract({ address: escrow.address, abi: ESCROW_ABI, functionName: "lock", args: [usdc.address, A[STRANGER], 1n, with0x(randHex()), BigInt(now + 7 * 86400 - 60)] });
  const receipt = await evm.pub.waitForTransactionReceipt({ hash: h });
  const { decodeEventLog } = await import("viem");
  const foreignId = receipt.logs.map((l) => { try { return decodeEventLog({ abi: ESCROW_ABI, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === "Locked").args.lockId;
  pool.locked = [lockedMsg(foreignId)];

  await advance(m, rec, {});
  assert.match(rec.next, /not for you/);

  // The user's ROOT lock expires and its expiry is final: the refund is due.
  userLock.expiryFinal = true;
  relays[0].tip = { height: userLock.expiryHeight + 500, finalizedHeight: userLock.expiryHeight + 400 };
  let refunds = 0;
  await advance(m, rec, { iceSigner: { refund: async () => (refunds++, "tx"), claim: async () => "tx" } });
  assert.notEqual(rec.state, "refund_due", "never offered");
  assert.equal(rec.state, "resolver_locked", `app state: ${rec.state} / ${rec.next}`);
  assert.equal(refunds, 0, "the ROOT refund is never sent by the app");
});
