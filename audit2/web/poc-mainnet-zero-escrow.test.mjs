// web/config/mainnet-ethereum.json ships escrow 0x000…000 and fromBlock 0; build-web.mjs only warns
// about the escrow and builds anyway, and the page never checks that the escrow has code. A page
// built from the default config (or a re-hosted copy whose config.json was edited) sends the
// purchase lock to an address without code: an ETH lock is a plain transfer that succeeds, the
// coins are gone, and only then the page fails on the missing Locked event. Anyone can announce a
// resolver on the market of that escrow address, so quotes do come.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NATIVE } from "../../src/evm.mjs";
import { DEFAULT_TIMING } from "../../src/protocol.mjs";
import { takeQuote } from "../../src/client/swap.mjs";
import { localEvm } from "../../test/helpers/evm.mjs";
import { ICE_RESOLVER, ICE_USER, ZERO, newSecret } from "./_lib.mjs";

const root = new URL("../..", import.meta.url).pathname;

test("the mainnet config builds with a zero escrow (warning only)", () => {
  const out = join(mkdtempSync(join(tmpdir(), "a2-main-")), "dist");
  const res = execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, `${root}web/config/mainnet-ethereum.json`, out], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(res, /built .* for Mainnet/);
});

test("a purchase against an escrow address without code burns the ETH", async () => {
  const evm = await localEvm();
  const user = evm.accounts[2], resolverEvm = evm.accounts[1];
  const { hashLock } = newSecret();
  const amount = 10n ** 18n;
  const m = { market: { escrow: ZERO, evmChainId: 31337, iceGenesis: "ab".repeat(32) }, timing: DEFAULT_TIMING, evmPub: evm.pub, pool: { publish: async () => [] } };
  const rec = {
    side: "buy", quote: null, notes: [],
    request: { id: "aa".repeat(32), side: "buy", rootAmount: (10n ** 19n).toString(), userIce: ICE_USER, userEvm: user, token: NATIVE, escrow: ZERO, evmChainId: 31337, iceGenesis: "ab".repeat(32), hashLock },
  };
  const quote = { resolverEvm, resolverIce: ICE_RESOLVER, tokenAmount: amount.toString(), validUntil: Math.floor(Date.now() / 1000) + 600 };
  const before = await evm.pub.getBalance({ address: ZERO });
  await assert.rejects(takeQuote(m, rec, quote, { evm: { pub: evm.pub, wallet: evm.wallet(2), account: user } }), /no Locked event/);
  assert.equal((await evm.pub.getBalance({ address: ZERO })) - before, amount, "1 ETH went to the zero address");
  assert.ok(rec.userLockTx, "the transaction was mined");
});
