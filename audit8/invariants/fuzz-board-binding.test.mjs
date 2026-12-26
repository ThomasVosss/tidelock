// Replay of signed board messages across markets, chains and requests (S8, B3): an announcement or a
// quote signed for one market is refused in every other, under random mutations of each bound field.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { makeAnnounce, readAnnounce, makeQuote, readQuote, makeRequest, readRequest } from "../../src/board/events.mjs";
import { newBoardKey, boardPublicKey } from "../../src/board/nostr.mjs";
import { iceAddress, HRP, ICE_GENESIS } from "../../test/helpers/resolver-harness.mjs";

const acct = privateKeyToAccount(`0x${"11".repeat(32)}`);
const signEvm = (message) => acct.signMessage({ message });
const escrowA = `0x${"aa".repeat(20)}`, escrowB = `0x${"bb".repeat(20)}`;
const marketA = { iceGenesis: ICE_GENESIS, evmChainId: 1, escrow: escrowA };

test("announcements and quotes do not survive a change of market, chain, genesis or request", async () => {
  const ice = await iceAddress("21".repeat(32));
  const userIce = await iceAddress("22".repeat(32));
  const boardSecret = newBoardKey();
  const ann = await makeAnnounce({ boardSecret, boardKey: boardPublicKey(boardSecret), signEvm, evm: acct.address, ice, market: marketA, markets: [] });
  assert.ok(await readAnnounce(ann, marketA, HRP), "valid in its own market");
  for (const other of [{ ...marketA, escrow: escrowB }, { ...marketA, evmChainId: 11155111 }, { ...marketA, iceGenesis: "00".repeat(32) }]) {
    assert.equal(await readAnnounce(ann, other, HRP), null, `refused in ${JSON.stringify(other)}`);
  }
  const userKey = newBoardKey();
  const base = { side: "sell", rootAmount: "1000", userIce, userEvm: `0x${"33".repeat(20)}`, token: `0x${"44".repeat(20)}`, escrow: escrowA, evmChainId: 1, iceGenesis: ICE_GENESIS, hashLock: "ab".repeat(32) };
  const reqEv = makeRequest(userKey, base, { pow: 0 });
  const request = readRequest(reqEv, marketA, HRP);
  assert.ok(request);
  const qEv = await makeQuote({ boardSecret, signEvm, request, resolverEvm: acct.address, resolverIce: ice, tokenAmount: 5n });
  const announces = new Map([[acct.address.toLowerCase(), await readAnnounce(ann, marketA, HRP)]]);
  assert.ok((await readQuote(qEv, request, announces, HRP)).quote, "valid for its request");
  // The same quote against requests that differ in one bound field each.
  const fields = { side: "buy", rootAmount: "1001", userIce: await iceAddress("23".repeat(32)), userEvm: `0x${"34".repeat(20)}`, token: `0x${"45".repeat(20)}`, escrow: escrowB, evmChainId: 5, hashLock: "cd".repeat(32) };
  for (const [k, v] of Object.entries(fields)) {
    const r2 = { ...request, [k]: v, id: makeRequest(userKey, { ...base, [k]: v }, { pow: 0 }).id };
    assert.equal((await readQuote(qEv, r2, announces, HRP)).quote, null, `quote refused when ${k} differs`);
  }
  // A request of another IceRoot network (another genesis) has another id: the quote binds it.
  const other = readRequest(makeRequest(userKey, { ...base, iceGenesis: "00".repeat(32) }, { pow: 0 }), { ...marketA, iceGenesis: "00".repeat(32) }, HRP);
  assert.equal((await readQuote(qEv, other, announces, HRP)).quote, null, "refused for the same terms on another IceRoot network");
  // A request for market A is not read in market B.
  assert.equal(readRequest(reqEv, { ...marketA, escrow: escrowB }, HRP), null);
});
