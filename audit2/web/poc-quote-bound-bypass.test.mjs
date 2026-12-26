// Round-1 L-2 drops a firm quote more than 2 % worse than its resolver's announced price. The check
// runs only when the resolver announced that token and side: a resolver that announces no price for
// it (or a different token) is not bounded at all, and its quote is shown as "best" when it is the
// only one. The user saw the indicative price of an honest resolver on the form.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { makeAnnounce, makeQuote, readAnnounce } from "../../src/board/events.mjs";
import { boardPublicKey, newBoardKey } from "../../src/board/nostr.mjs";
import { requestQuotes } from "../../src/client/swap.mjs";
import { ICE_RESOLVER, ICE_USER } from "./_lib.mjs";

const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const market = { iceGenesis: "ab".repeat(32), evmChainId: 11155111, escrow: "0x" + "e5".repeat(20) };
const FAIR = 2_000_000n; // 2 USDC per ROOT

async function resolver(markets) {
  const acct = privateKeyToAccount(`0x${"7".repeat(64)}`);
  const boardSecret = newBoardKey();
  const ev = await makeAnnounce({ boardSecret, boardKey: boardPublicKey(boardSecret), signEvm: (message) => acct.signMessage({ message }), evm: acct.address, ice: ICE_RESOLVER, market, markets, name: "R" });
  return { acct, boardSecret, announce: await readAnnounce(ev, market, "tice") };
}

async function quotesFrom(r, tokenAmount) {
  let onQuote;
  const m = {
    market, hrp: "tice", risk: null, maxQuoteDeviationBps: 200,
    resolvers: () => [r.announce],
    pool: {
      subscribe: (_f, cb) => ((onQuote = cb), () => {}),
      publish: async (ev) => {
        const request = { ...JSON.parse(ev.content), id: ev.id, pubkey: ev.pubkey };
        await onQuote(await makeQuote({ boardSecret: r.boardSecret, signEvm: (message) => r.acct.signMessage({ message }), request, resolverEvm: r.acct.address, resolverIce: ICE_RESOLVER, tokenAmount }));
      },
    },
  };
  return requestQuotes(m, { side: "sell", token: USDC, rootAmount: (100n * 10n ** 18n).toString(), userIce: ICE_USER, userEvm: "0x" + "12".repeat(20), waitMs: 20 });
}

test("a resolver that announces no price for the token quotes 1 % of the fair price and it is kept", async () => {
  const lowball = 100n * FAIR / 100n; // 2 USDC for 100 ROOT instead of 200
  const bounded = await quotesFrom(await resolver([{ token: USDC, decimals: 6, sell: { pricePerRoot: FAIR.toString(), minRoot: "1", maxRoot: (10n ** 24n).toString() }, buy: null }]), lowball);
  assert.equal(bounded.quotes.length, 0, "with the market announced, the bound drops it");
  assert.match(bounded.problems.join(), /far from its announced price/);

  const unbounded = await quotesFrom(await resolver([]), lowball);
  assert.equal(unbounded.quotes.length, 1, "with no market announced, the same quote is kept");
  assert.equal(unbounded.quotes[0].tokenAmount, lowball.toString());
});
