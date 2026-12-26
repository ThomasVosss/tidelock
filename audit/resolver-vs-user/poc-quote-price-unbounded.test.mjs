// PoC: nothing bounds a firm quote by the price the same resolver announced (the "You pay about"
// figure the form shows) or by a user limit. A resolver advertises the best indicative price, wins
// the form's estimate, then quotes 3x on a BUY; readQuote accepts it and requestQuotes ranks it as
// "best" when it is the only answer (the Node flow and the e2e script take quotes[0]).
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { makeAnnounce, makeQuote, readAnnounce, readQuote } from "../../src/board/events.mjs";
import { boardPublicKey, newBoardKey } from "../../src/board/nostr.mjs";
import { quoteAmount } from "../../src/protocol.mjs";
import { iceAddr, randHex } from "./helpers.mjs";

test("BUY: a quote at 3x the resolver's own announced price passes every check", async () => {
  const market = { iceGenesis: "aa".repeat(32), evmChainId: 31337, escrow: "0x2222222222222222222222222222222222222222" };
  const usdc = "0x1111111111111111111111111111111111111111";
  const acct = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const boardSecret = newBoardKey();
  const boardKey = boardPublicKey(boardSecret);
  const price = 250_000n; // 0.25 USDC per ROOT, announced
  const ann = await makeAnnounce({
    boardSecret, boardKey, signEvm: (t) => acct.signMessage({ message: t }), evm: acct.address, ice: iceAddr(2), market,
    markets: [{ token: usdc, symbol: "USDC", decimals: 6, buy: { pricePerRoot: String(price), minRoot: "1", maxRoot: (10n ** 24n).toString() }, sell: null }],
  });
  const a = await readAnnounce(ann, market, "tice");
  assert.ok(a);
  const rootAmount = 1000n * 10n ** 18n;
  const request = {
    id: randHex(), pubkey: boardPublicKey(newBoardKey()), side: "buy", rootAmount: String(rootAmount), userIce: iceAddr(1),
    userEvm: "0x3333333333333333333333333333333333333333", token: usdc, escrow: market.escrow, evmChainId: market.evmChainId, iceGenesis: market.iceGenesis, hashLock: randHex(),
  };
  const fair = quoteAmount(rootAmount, price);
  const q = await makeQuote({ boardSecret, signEvm: (t) => acct.signMessage({ message: t }), request, resolverEvm: acct.address, resolverIce: iceAddr(2), tokenAmount: fair * 3n });
  const { quote, problem } = await readQuote(q, request, new Map([[acct.address.toLowerCase(), a]]), "tice");
  assert.equal(problem, null);
  assert.equal(BigInt(quote.tokenAmount), fair * 3n, "accepted: the user would lock 750 USDC for what was shown as about 250");
});
