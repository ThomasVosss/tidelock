// PoC: takeQuote (SELL) sets the user's lock expiry to `tip.height + iceLongBlocks` with the tip of
// one relay (m.ice) and no sanity bound; keySigner signs it as is, and the resolver's check
// (resolverChecksUserIceLock) has a lower bound on the time left but no upper bound. A relay that
// adds 10 000 000 to the tip makes the user lock ROOT for about 2.5 years: if the resolver then does
// not lock (offline, out of inventory, or colluding with the relay), the ROOT cannot be refunded
// until that height is final. The desktop-wallet flow shows the same inflated height to type in.
//
// NEEDS THE DEVNET RUNNING (see poc-lock-list-first-page.test.mjs for the commands).
// Run: node --test audit/iceroot/poc-unbounded-lock-expiry.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { IceRootApi } from "../../src/iceroot/api.mjs";
import { createMarket, keySigner, takeQuote } from "../../src/client/swap.mjs";
import { newBoardKey } from "../../src/board/nostr.mjs";
import { DEFAULT_TIMING, resolverChecksUserIceLock } from "../../src/protocol.mjs";
import { DEVNET_API, devnet, devnetUp, hex32, proxyRelay, waitFor } from "./_lib.mjs";

const up = await devnetUp();
const ROOT = 10n ** 18n;
const SHIFT = 10_000_000;

test("one relay's tip sets a 2.5-year expiry on the user's ROOT lock", { skip: !up && "devnet not running", timeout: 300_000 }, async () => {
  const { core, chain, wallets, genesisHash, hrp } = await devnet();
  const direct = new IceRootApi(DEVNET_API);
  const bank = core.keyFromSeed(chain, wallets.accounts[2].seed);
  const user = core.keyFromSeed(chain, hex32());
  const resolverIce = core.keyFromSeed(chain, hex32()).address;
  const bacc = await direct.account(bank.address);
  await direct.submit(core.transfer(chain, bank, bacc.nextNonce, await direct.buildContext(), [{ address: user.address, amount: 100n * ROOT }]).bytes);
  await waitFor(async () => (await direct.balance(user.address)) > 0n, "user funded", 120);

  const relay = await proxyRelay(DEVNET_API, (route, json) => {
    if (route === "/network/status") json.current_block_identifier.index += SHIFT;
  });
  after(relay.close);
  const ice = new IceRootApi(relay.url);
  const pool = { subscribe: () => () => {}, publish: async () => {}, query: async () => [] };
  const m = createMarket({ ice: { genesisHash, hrp }, evm: { chainId: 31337, escrow: "0x" + "11".repeat(20) } }, { pool, evmPub: {}, ice });

  const secret = core.newSecret();
  const request = { id: hex32(), pubkey: hex32(), side: "sell", rootAmount: (40n * ROOT).toString(), userIce: user.address, userEvm: "0x" + "22".repeat(20), token: "0x" + "33".repeat(20), escrow: "0x" + "11".repeat(20), evmChainId: 31337, hashLock: core.hashLock(secret) };
  const quote = { id: hex32(), pubkey: hex32(), tokenAmount: "1000", resolverIce, resolverEvm: "0x" + "44".repeat(20), validUntil: Math.floor(Date.now() / 1000) + 300 };
  const rec = { v: 1, id: request.id, side: "sell", state: "quoted", secret, boardSecret: newBoardKey(), request, quotes: [quote], quote: null, userLock: null, notes: [] };

  await takeQuote(m, rec, quote, { iceSigner: keySigner({ core, chain, key: user, ice }) });
  const lock = await waitFor(async () => direct.lock(rec.userLock), "the user's lock in a block", 120);
  const realTip = (await direct.status()).height;
  const years = ((lock.expiryHeight - realTip) * DEFAULT_TIMING.blockSeconds) / (365 * 86400);
  console.log(`  real tip ${realTip}; the user's ROOT lock expires at ${lock.expiryHeight} (~${years.toFixed(2)} years)`);
  assert.ok(lock.expiryHeight > realTip + SHIFT, "the lock on chain carries the inflated expiry");
  assert.equal(lock.expiryFinal, false);

  // The resolver accepts it (only a lower bound): the swap proceeds as if nothing were wrong.
  const order = { resolverIce, userIce: user.address, rootAmount: request.rootAmount, hashLock: request.hashLock };
  const check = resolverChecksUserIceLock({ order, lock, tip: { height: realTip, finalizedHeight: lock.createdHeight }, timing: DEFAULT_TIMING, nowSeconds: 0 });
  assert.equal(check.ok, true);
  m.close();
  core.close();
});
