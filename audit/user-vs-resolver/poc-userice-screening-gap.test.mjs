// MEDIUM — the resolver screens only the user's EVM address, never the IceRoot address that RECEIVES
// ROOT on a BUY.
//
// src/resolver/bot.mjs onRequest(): `const screened = await risk.check(r.userEvm);` — the one and
// only screening call, always on userEvm. src/risk.mjs only understands EVM addresses (lists, the
// oracle, the explorer, the API). Nothing screens r.userIce anywhere in the resolver.
//
// On a BUY the user funds tokens from userEvm (screened) and the resolver sends ROOT to userIce
// (never screened). A party blocked on the EVM side simply funds from a fresh clean EVM address and
// nominates a sanctioned/blocked IceRoot address as the ROOT recipient: the swap proceeds and the
// resolver delivers ROOT to it. (The on-chain escrow oracle is EVM-only too, so it cannot help.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, newSecret, iceAddress, ROOT, ETH, until, sleep } from "./harness.mjs";
import { evmClients, evmLock } from "../../src/evm.mjs";
import { hardhatKey } from "./harness.mjs";

test("MEDIUM: EVM address is screened but the ROOT-receiving IceRoot address is not (BUY)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tidelock-screen-"));
  const blockedEvm = "0x000000000000000000000000000000000000dEaD";
  const listFile = join(dir, "list.txt");
  writeFileSync(listFile, `${blockedEvm}\n`);
  const env = await setup({ dir, config: { risk: { failClosed: true, listFile } } });
  try {
    // (a) Screening works on the EVM side: a request whose userEvm is listed gets no quote.
    const blocked = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce: await iceAddress("11".repeat(32)), userEvm: blockedEvm, hashLock: newSecret().hashLock });
    assert.equal(await until(() => env.quotes.get(blocked.request.id)?.length, 2500), false, "listed userEvm refused");

    // (b) The same actor funds from a CLEAN EVM address and names an IceRoot recipient that is never
    // checked. The BUY completes and the resolver locks ROOT for that IceRoot address.
    const sanctionedIce = await iceAddress("de" + "ad".repeat(31)); // stands for a would-be blocked ROOT recipient
    const userEvmIndex = 5;
    const userEvm = env.evm.accounts[userEvmIndex];
    const { hashLock } = newSecret();
    const buy = await env.request({ side: "buy", rootAmount: 100n * ROOT, userIce: sanctionedIce, userEvm, hashLock });
    const q = await env.waitQuote(buy.request.id, 6000);
    assert.ok(q, "clean userEvm quoted even though the ROOT recipient is unscreened");

    // The user locks its ETH for the resolver (long expiry), then the resolver locks ROOT for userIce.
    const userClients = evmClients({ chainId: 31337, rpcUrl: env.evm.url, privateKey: hardhatKey(userEvmIndex) });
    const now = Math.floor(Date.now() / 1000);
    const { lockId } = await evmLock(userClients, env.evm.escrow.address, { token: q.token, recipient: env.resolverEvm, amount: BigInt(q.tokenAmount), hashLock: `0x${hashLock}`, expiry: now + 8 * 3600 });
    await env.evm.mine(2);
    await env.take(buy.boardSecret, buy.request, q, lockId.slice(2));

    for (let i = 0; i < 8; i++) { await env.resolver.tick(); await sleep(150); }

    const rootLock = env.ice.state.submitted.find((t) => t.kind === "htlc-lock" && t.operation.recipient === sanctionedIce);
    assert.ok(rootLock, "resolver locked ROOT for the never-screened IceRoot recipient");
    assert.equal(rootLock.operation.recipient, sanctionedIce);
    console.log("ROOT delivered to unscreened recipient", sanctionedIce.slice(0, 16), "amount", rootLock.operation.amount);
  } finally {
    await env.close();
  }
});
