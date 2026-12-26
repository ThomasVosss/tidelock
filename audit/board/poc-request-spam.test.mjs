// PoC: the resolver's anti-spam is keyed on the request's board pubkey and on the hashLock, but BOTH
// are freely chosen by the requester and are meant to be fresh every time.
//
// src/resolver/bot.mjs onRequest():
//   const recent = (perAuthor.get(r.pubkey) ?? []).filter(...); if (recent.length >= 5) return;
//   if (usedHashLocks.has(r.hashLock)) return ...;
//
// The legitimate client (src/client/swap.mjs requestQuotes) already mints a brand-new board key
// (newBoardKey()) and a brand-new random hashLock for every request. An attacker does the same: each
// spam request carries a unique pubkey and a unique (arbitrary, no preimage needed) 32-byte hashLock,
// so neither the per-author counter nor the hashLock dedup ever fires. Every request therefore drives
// the resolver through risk screening + price/inventory reads + an EIP-191 quote signature — unbounded
// work for a cost of one cheap signed event per request. This test reproduces the exact gate logic and
// shows it never trips.
import { test } from "node:test";
import assert from "node:assert/strict";
import { signEvent, newBoardKey } from "../../src/board/nostr.mjs";
import { KIND, makeRequest, readRequest } from "../../src/board/events.mjs";

const HRP = "tice";
const ICE = (c) => `tice1${c.repeat(58)}`;
const market = { iceGenesis: "ab".repeat(32), evmChainId: 11155111, escrow: "0x1111111111111111111111111111111111111111" };
const TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

test("fresh-key + fresh-hashLock requests defeat the resolver's per-author and dedup gates", () => {
  // The resolver's two in-memory guards.
  const perAuthor = new Map();
  const usedHashLocks = new Set();
  const gatePasses = (r) => {
    const recent = (perAuthor.get(r.pubkey) ?? []).filter((t) => t > Date.now() - 60_000);
    if (recent.length >= 5) return false;            // "one board key, at most five requests a minute"
    perAuthor.set(r.pubkey, [...recent, Date.now()]);
    if (usedHashLocks.has(r.hashLock)) return false; // "a hash lock seen before, not quoted"
    usedHashLocks.add(r.hashLock);
    return true;                                     // -> resolver now does risk + pricing + signs a quote
  };

  const N = 500;
  let quoted = 0;
  const rnd = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < N; i++) {
    // Exactly what a client (or an attacker) produces: new board key + new arbitrary hashLock.
    const ev = makeRequest(newBoardKey(), {
      side: "sell", rootAmount: "50", userIce: ICE("u"), userEvm: "0x2222222222222222222222222222222222222222",
      token: TOKEN, ...market, hashLock: rnd(),
    });
    const r = readRequest(ev, market, HRP);
    assert.ok(r, "every spam request is a well-formed, validly signed request");
    if (gatePasses(r)) quoted++;
  }
  // Not a single request was throttled: the resolver would quote all N within one minute.
  assert.equal(quoted, N, `every request passed the gates and would be quoted, got ${quoted}/${N}`);
});
