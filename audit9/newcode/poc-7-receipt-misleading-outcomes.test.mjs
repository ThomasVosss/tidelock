// LOW (W-1 bypasses: real records, misleading receipt).
//
// W-1 made every figure of a receipt come from a lock on chain that carries the order's terms. Two
// cases still print a receipt with no "NOT VERIFIED" mark that states something the chains do not
// show:
//  a) "REFUNDED ... nothing was exchanged" whenever ONE leg is refunded, even when the other leg was
//     claimed by the user: here a purchase whose resolver forgot to claim (poc-1): the buyer claimed
//     the ROOT and refunded the tokens, and the receipt says the funds went back and nothing moved.
//  b) "COMPLETED", "An independent liquidity provider (resolver) that signed the price quote", for
//     a "swap" between two addresses of the same person at a price they chose: the receipt never
//     checks the quote's signature (the record is the device's own notes), so a record with no
//     signature at all passes, and nothing tells the reader the counterparty may be the holder.
// Asserts both on r11; patch 06 marks (a) as not verified (one leg claimed, the other refunded) and
// (b) as not verified (no valid quote signature), and words the counterparty as what it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { startEvm, newSecret, ETH, hardhatKey } from "../../test/helpers/resolver-harness.mjs";
import { quoteMessage } from "../../src/protocol.mjs";
import { buildReceipt } from "../../src/client/report.mjs";
import { NATIVE } from "../../src/evm.mjs";

const ICE_A = `tice1${"q".repeat(58)}`, ICE_B = `tice1${"p".repeat(58)}`;
const iceView = (o) => ({ kind: "htlc", assetId: "0".repeat(64), amount: 1000n * 10n ** 18n, createdHeight: 100, closedHeight: 200, expiryHeight: 5000, ...o });

test("a) a purchase whose buyer got the ROOT and refunded the tokens prints as REFUNDED, nothing exchanged", async () => {
  const evm = await startEvm();
  try {
    const [user, resolver] = [evm.accounts[2], evm.accounts[3]];
    const { hashLock, secret } = newSecret();
    const expiry = (await evm.now()) + 3600;
    const userLock = await evm.userLock(2, { token: NATIVE, recipient: resolver, amount: ETH, hashLock, expiry });
    await evm.warp(3601);
    await evm.escrow.as(2).write("refund", [userLock]);
    const request = { id: "44".repeat(32), side: "buy", rootAmount: (1000n * 10n ** 18n).toString(), userIce: ICE_A, userEvm: user, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const quote = { tokenAmount: ETH.toString(), resolverEvm: resolver, resolverIce: ICE_B, validUntil: 1 };
    const rec = { id: request.id, side: "buy", request, quote, userLock: userLock.slice(2), resolverLock: "ab".repeat(32) };
    const m = { evmPub: evm.pub, market: { escrow: evm.escrow.address }, fromBlock: 0, iceLock: async () => iceView({ sender: ICE_B, recipient: ICE_A, hashLock, state: "claimed", secret }) };
    const r = await buildReceipt(m, rec, { token: { symbol: "ETH", decimals: 18 } });
    console.log(`outcome "${r.outcome}", IceRoot leg ${r.iceLeg?.state}, Ethereum leg ${r.evmLeg?.state}, problems: [${r.problems.join("; ")}]`);
    // PATCHED: "not verified", with the reason.
    assert.equal(r.outcome, "refunded", "the receipt says refunded");
    assert.equal(r.iceLeg.state, "claimed", "while the buyer received the ROOT");
    assert.equal(r.problems.length, 0, "and lists no problem");
  } finally {
    evm.close();
  }
});

test("b) a self-made swap between two addresses of one person, with no quote signature, prints as COMPLETED", async () => {
  const evm = await startEvm();
  try {
    const [me, alsoMe] = [evm.accounts[2], evm.accounts[3]];
    const { hashLock, secret } = newSecret();
    // "Sale" of 1000 ROOT at a price the holder picks: its own second address locks 50 ETH to it.
    const lock = await evm.userLock(3, { token: NATIVE, recipient: me, amount: 50n * ETH, hashLock, expiry: (await evm.now()) + 3600 });
    await evm.escrow.as(2).write("claim", [lock, `0x${secret}`]);
    const request = { id: "55".repeat(32), side: "sell", rootAmount: (1000n * 10n ** 18n).toString(), userIce: ICE_A, userEvm: me, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const quote = { tokenAmount: (50n * ETH).toString(), resolverEvm: alsoMe, resolverIce: ICE_B, validUntil: 1 }; // no sig
    const rec = { id: request.id, side: "sell", request, quote, userLock: "cd".repeat(32), resolverLock: lock.slice(2) };
    const m = { evmPub: evm.pub, market: { escrow: evm.escrow.address }, fromBlock: 0, iceLock: async () => iceView({ sender: ICE_A, recipient: ICE_B, hashLock, state: "claimed", secret }) };
    const r = await buildReceipt(m, rec, { token: { symbol: "ETH", decimals: 18 } });
    console.log(`outcome "${r.outcome}" at ${r.amounts.pricePerRoot} ETH per ROOT, problems: [${r.problems.join("; ")}]`);
    // PATCHED: "not verified": the quote carries no valid signature of the counterparty.
    assert.equal(r.outcome, "completed", "a completed sale at a price of the holder's choosing");
    assert.equal(r.problems.length, 0);
  } finally {
    evm.close();
  }
});

test("control: a sale with its resolver's signed quote, both legs claimed, prints as completed", async () => {
  const evm = await startEvm();
  try {
    const [me, resolver] = [evm.accounts[2], evm.accounts[3]];
    const { hashLock, secret } = newSecret();
    const lock = await evm.userLock(3, { token: NATIVE, recipient: me, amount: ETH / 10n, hashLock, expiry: (await evm.now()) + 3600 });
    await evm.escrow.as(2).write("claim", [lock, `0x${secret}`]);
    const request = { id: "66".repeat(32), side: "sell", rootAmount: (1000n * 10n ** 18n).toString(), userIce: ICE_A, userEvm: me, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const terms = { ...request, requestId: request.id, resolverEvm: resolver, resolverIce: ICE_B, tokenAmount: (ETH / 10n).toString(), validUntil: 1_900_000_000 };
    const sig = await privateKeyToAccount(hardhatKey(3)).signMessage({ message: quoteMessage(terms) });
    const quote = { ...terms, sig };
    const rec = { id: request.id, side: "sell", request, quote, userLock: "cd".repeat(32), resolverLock: lock.slice(2) };
    const m = { evmPub: evm.pub, market: { escrow: evm.escrow.address }, fromBlock: 0, iceLock: async () => iceView({ sender: ICE_A, recipient: ICE_B, hashLock, state: "claimed", secret }) };
    const r = await buildReceipt(m, rec, { token: { symbol: "ETH", decimals: 18 } });
    assert.equal(r.outcome, "completed");
    assert.deepEqual(r.problems, []);
  } finally {
    evm.close();
  }
});
