// PoC (BUY ROOT with the in-app key): the claim is signed by the claimer and pays its own fee, so a
// buyer whose IceRoot account holds no ROOT yet (the normal case for someone buying ROOT) cannot
// claim: the node refuses it (insufficient_balance). Nothing checks the fee balance before signing,
// and the signed claim, secret included, has already been handed to the relay. Every retry hands
// it over again. The relay (or whoever reads its logs) can claim the user's token lock right away;
// together with poc-buy-completed-without-root this ends with the tokens gone and no ROOT.
//
// NEEDS THE DEVNET RUNNING (see poc-lock-list-first-page.test.mjs for the commands).
// Run: node --test audit/iceroot/poc-claim-refused-secret-out.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { keySigner } from "../../src/client/swap.mjs";
import { DEVNET_API, devnet, devnetUp, hex32, proxyRelay, waitFor } from "./_lib.mjs";

const up = await devnetUp();
const ROOT = 10n ** 18n;

test("a refused claim still delivers the secret to the relay", { skip: !up && "devnet not running", timeout: 300_000 }, async () => {
  const { core, chain, wallets } = await devnet();
  const direct = new IceRootApi(DEVNET_API);
  const resolver = core.keyFromSeed(chain, wallets.accounts[0].seed);
  const buyer = core.keyFromSeed(chain, hex32()); // the web app's fresh test key: 0 ROOT

  const secret = core.newSecret();
  const racc = await direct.account(resolver.address);
  const lock = core.htlcLock(chain, resolver, racc.nextNonce, await direct.buildContext(), { recipient: buyer.address, amount: 200n * ROOT, hashLock: core.hashLock(secret), expiryHeight: (await direct.status()).height + 300 });
  await direct.submit(lock.bytes);
  await waitFor(async () => direct.lock(lock.lockId), "the resolver's ROOT lock in a block", 120);

  const seen = [];
  const relay = await proxyRelay(DEVNET_API, () => {}, { onRequest: (route, body) => route === "/transaction/submit" && seen.push(body.transactions[0].signed_transaction) });
  after(relay.close);
  const signer = keySigner({ core, chain, key: buyer, ice: new IceRootApi(relay.url) });

  for (let i = 0; i < 2; i++) await assert.rejects(signer.claim({ lockId: lock.lockId, secret }), /insufficient_balance/);
  assert.equal((await direct.lock(lock.lockId)).state, "open", "no ROOT was received");
  assert.equal(seen.length, 2);
  const decoded = JSON.stringify(core.decode(chain, seen[0]));
  console.log(`  the relay received ${seen.length} refused claims; decoded: ${decoded.slice(0, 160)}...`);
  assert.ok(decoded.includes(secret) || seen[0].includes(secret), "the secret is readable in what the relay received");
  core.close();
});
