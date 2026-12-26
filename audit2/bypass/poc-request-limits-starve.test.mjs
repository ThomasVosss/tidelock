// MEDIUM: the M-8 / H-5 limits key on values a requester also mints for free, or are global:
//  (a) maxQuotesPerMinute (30) is one budget for everyone, and a request uses it before it is priced
//      or screened. 30 minimum-size requests a minute, from fresh board keys and never-funded
//      addresses, and no honest request is ever quoted. Each costs one signed event.
//  (b) maxRequestsPerUser counts the addresses a request NAMES, which nobody proves to own. Five
//      requests a minute naming a victim's EVM (or IceRoot) address and the victim's own requests
//      are dropped silently, by every resolver at once.
//  (c) maxUntakenShare: the untaken half is shared by honest and attacking quotes, so the fix
//      leaves new quoting fully blocked once attackers hold that half (and with
//      poc-take-bogus-lock-reserves-forever, the whole book).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup, newSecret, iceAddress, ROOT, sleep, logged } from "../../test/helpers/resolver-harness.mjs";

const freshIce = () => iceAddress(randomBytes(32).toString("hex"));
const freshEvm = () => `0x${randomBytes(20).toString("hex")}`;

test("(a) 30 free minimum-size requests a minute use the global quote budget", async () => {
  const env = await setup();
  try {
    for (let i = 0; i < 30; i++) await env.request({ side: "sell", rootAmount: 10n * ROOT, userIce: await freshIce(), userEvm: freshEvm(), hashLock: newSecret().hashLock });
    await sleep(1500);
    const honest = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: await freshIce(), userEvm: env.evm.accounts[3], hashLock: newSecret().hashLock });
    assert.equal(await env.waitQuote(honest.request.id, 3000), null, "the honest request is not quoted");
    assert.ok(logged(new RegExp(`request ${honest.request.id.slice(0, 8)}: quote budget for this minute used up`)));
  } finally {
    await env.close();
  }
});

test("(b) requests that merely name the victim's address lock the victim out", async () => {
  const env = await setup();
  try {
    const victimEvm = env.evm.accounts[5];
    for (let i = 0; i < 5; i++) await env.request({ side: "buy", rootAmount: 10n * ROOT, userIce: await freshIce(), userEvm: victimEvm, hashLock: newSecret().hashLock });
    await sleep(1500);
    const own = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: await freshIce(), userEvm: victimEvm, hashLock: newSecret().hashLock });
    assert.equal(await env.waitQuote(own.request.id, 3000), null, "the victim's own request is dropped without a word");
    const other = await env.request({ side: "sell", rootAmount: 100n * ROOT, userIce: await freshIce(), userEvm: env.evm.accounts[6], hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(other.request.id), "control: another user is quoted at the same moment");
  } finally {
    await env.close();
  }
});

test("(c) attackers holding the untaken half block every new quote, honest ones included", async () => {
  const env = await setup();
  try {
    const big = await env.request({ side: "sell", rootAmount: 49_000n * ROOT, userIce: await freshIce(), userEvm: freshEvm(), hashLock: newSecret().hashLock });
    assert.ok(await env.waitQuote(big.request.id));
    const honest = await env.request({ side: "sell", rootAmount: 5_000n * ROOT, userIce: await freshIce(), userEvm: env.evm.accounts[3], hashLock: newSecret().hashLock });
    assert.equal(await env.waitQuote(honest.request.id, 3000), null, "half the book is idle but nothing can be quoted from it");
  } finally {
    await env.close();
  }
});
