// A resolver's name is shown in the quote list as "<name> · <short address>[ · best]". The name is
// stripped of a list of control and bidi characters, but the list misses other invisible or bidi
// characters (U+061C ARABIC LETTER MARK, U+2060..U+2064, U+3164 HANGUL FILLER, U+00AD), and nothing
// stops the name from carrying its own " · 0x…" address and " · best" marker, so a resolver's line
// can show another resolver's short address and the "best" label first.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { makeAnnounce, readAnnounce } from "../../src/board/events.mjs";
import { boardPublicKey, newBoardKey } from "../../src/board/nostr.mjs";
import { ICE_RESOLVER } from "./_lib.mjs";

const market = { iceGenesis: "ab".repeat(32), evmChainId: 11155111, escrow: "0x" + "e5".repeat(20) };
const short = (a) => `${a.slice(0, 10)}…${a.slice(-6)}`; // as web/app.mjs

test("names keep invisible/bidi characters and can imitate the address and 'best' marker", async () => {
  const acct = privateKeyToAccount(`0x${"9".repeat(64)}`);
  const trustedLooking = "0x1c7D4B19…7C7238";
  const name = `Ice\u061CPool\u2060\u3164\u00AD · ${trustedLooking} · best`;
  const boardSecret = newBoardKey();
  const ev = await makeAnnounce({ boardSecret, boardKey: boardPublicKey(boardSecret), signEvm: (message) => acct.signMessage({ message }), evm: acct.address, ice: ICE_RESOLVER, market, markets: [], name });
  const a = await readAnnounce(ev, market, "tice");
  assert.ok(a, "announcement accepted");
  for (const ch of ["\u061C", "\u2060", "\u3164", "\u00AD"]) assert.ok(a.name.includes(ch), `kept U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
  const line = `${a.name || "Resolver"} · ${short(acct.address)}`;
  assert.ok(line.indexOf(trustedLooking) < line.indexOf(short(acct.address)), "the imitated address is read first");
  assert.match(line, /· best ·/);
});
