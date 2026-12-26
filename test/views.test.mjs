// How chain views are combined and checked: several IceRoot relays must agree, a status that
// does not make sense is refused, finality fails closed, and a malformed board entry is ignored.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { IceRootApi, readLockAgreed, statusAgreed } from "../src/iceroot/api.mjs";
import { isFinalAt } from "../src/protocol.mjs";
import { readAnnounce, KIND, marketTag } from "../src/board/events.mjs";
import { newBoardKey, signEvent } from "../src/board/nostr.mjs";

const st = (height, finalizedHeight) => ({ status: async () => ({ height, finalizedHeight, timestampMs: Date.now() }) });
const lk = (over = {}) => ({ lock: async (id) => ({ lockId: id, kind: "htlc", assetId: "0".repeat(64), amount: 5n, sender: "a", recipient: "b", hashLock: "h", expiryHeight: 900, state: "open", createdHeight: 10, closedHeight: null, secret: null, expiryFinal: false, ...over }) });

test("statusAgreed: highest tip for time left, lowest tip as a base, lowest finalized height", async () => {
  const s = await statusAgreed([st(1000, 920), st(1010, 930), st(1005, 900)]);
  assert.deepEqual([s.height, s.lowHeight, s.finalizedHeight], [1010, 1000, 900]);
  await assert.rejects(statusAgreed([st(1000, 900), st(1200, 900)]), /disagree about the tip/);
  assert.equal((await statusAgreed([st(1000, 900), st(1001, null)])).finalizedHeight, null);
});

test("readLockAgreed compares state, heights and secret too", async () => {
  assert.equal((await readLockAgreed([lk(), lk()], "x")).state, "open");
  await assert.rejects(readLockAgreed([lk(), lk({ state: "claimed" })], "x"), /disagree/);
  await assert.rejects(readLockAgreed([lk(), lk({ createdHeight: 1 })], "x"), /disagree/);
});

test("finality fails closed on anything missing or malformed", () => {
  assert.equal(isFinalAt(10, { finalizedHeight: 10 }), true);
  for (const [c, f] of [[11, 10], [null, 10], [10, null], [10, NaN], ["5", 10], [10, "20"]]) assert.equal(isFinalAt(c, { finalizedHeight: f }), false);
});

test("a relay status that does not make sense is refused", async () => {
  let answer;
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/network/list")) return res.end(JSON.stringify({ network_identifiers: [{ network: "t" }] }));
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  const epoch = new Date(Date.now() - 8000 * 1000).toISOString(); // 1000 slots of 8 s ago
  const api = new IceRootApi(url, { expect: { chainId: 17668, genesisHash: "ab".repeat(32), epoch, blockSeconds: 8, cacheMs: 0 } });
  const base = (h, f, over = {}) => ({ current_block_identifier: { index: h }, current_block_timestamp: Date.now(), metadata: { finalized_height: f, chain_id: 17668 }, genesis_block_identifier: { hash: "ab".repeat(32) }, sync_status: { synced: true }, ...over });
  try {
    answer = base(900, 880);
    assert.equal((await api.status()).finalizedHeight, 880);
    for (const [a, why] of [
      [base(900, 901), /finalized height/],
      [base(900, "final"), /finalized height/],
      [base(900, 880, { sync_status: { synced: false } }), /not synced/],
      [base(900, 880, { metadata: { finalized_height: 880, chain_id: 27668 } }), /chain 27668/],
      [base(900, 880, { genesis_block_identifier: { hash: "cd".repeat(32) } }), /another genesis/],
      [base(900, 880, { current_block_timestamp: Date.now() - 3600e3 }), /stale/],
      [base(5000, 880), /ahead of the clock/],
    ]) {
      answer = a;
      await assert.rejects(api.status(), why);
    }
  } finally {
    srv.close();
  }
});

test("a malformed announcement is ignored, never fatal", async () => {
  const market = { iceGenesis: "ab".repeat(32), evmChainId: 1, escrow: `0x${"11".repeat(20)}` };
  const ev = signEvent(newBoardKey(), { kind: KIND.ANNOUNCE, tags: [["t", marketTag(market)]], content: JSON.stringify({ v: 1, markets: [null] }) });
  assert.equal(await readAnnounce(ev, market, "tice"), null);
});

test("the relay limits REQ messages per client and trusts only the proxy's own X-Forwarded-For entry", async () => {
  const { startRelay } = await import("../src/relay/server.mjs");
  const ws = (await import("ws")).default;
  const relay = await startRelay({ port: 0, trustProxy: true });
  const open = (xff) => new Promise((res) => {
    const s = new ws(relay.url, { headers: { "x-forwarded-for": xff } });
    s.on("open", () => res({ s, closed: false }));
    s.on("close", () => res({ s, closed: true }));
  });
  try {
    // Spoofed left entries, one real client address appended by the proxy: one client, capped at 20.
    const conns = [];
    for (let i = 0; i < 25; i++) conns.push(await open(`203.0.113.${i}, 198.51.100.7`));
    await new Promise((r) => setTimeout(r, 200));
    const live = conns.filter((c) => c.s.readyState === 1).length;
    assert.equal(live, 20);
    // REQ flood on one connection: refused once the per-minute budget is used.
    const c = conns.find((x) => x.s.readyState === 1).s;
    const replies = [];
    c.on("message", (m) => replies.push(JSON.parse(m.toString())[0]));
    for (let i = 0; i < 100; i++) c.send(JSON.stringify(["REQ", "x", { kinds: [KIND.REQUEST] }]));
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(replies.filter((t) => t === "CLOSED").length >= 30, "the excess REQs are refused");
    for (const x of conns) x.s.terminate();
  } finally {
    relay.close();
  }
});
