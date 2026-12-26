// The board: signed events, the relay, the pool, and the five message kinds.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { RelayPool, boardPublicKey, newBoardKey, signEvent, verifyEvent, matches } from "../src/board/nostr.mjs";
import { KIND, makeAnnounce, makeLocked, makeQuote, makeRequest, makeTake, marketTag, readAnnounce, readLocked, readQuote, readRequest, readTake } from "../src/board/events.mjs";
import { startRelay } from "../src/relay/server.mjs";

const HRP = "tice";
const ICE = (c) => `tice1${c.repeat(58)}`;
const market = { iceGenesis: "ab".repeat(32), evmChainId: 11155111, escrow: "0x1111111111111111111111111111111111111111" };
const TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

let relayA, relayB;
before(async () => {
  relayA = await startRelay({ port: 0 });
  relayB = await startRelay({ port: 0 });
});
after(() => {
  relayA.close();
  relayB.close();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("events: a signed event verifies; any change breaks it", () => {
  const sk = newBoardKey();
  const e = signEvent(sk, { kind: 1, tags: [["t", "x"]], content: "hello" });
  assert.equal(e.pubkey, boardPublicKey(sk));
  assert.equal(verifyEvent(e), true);
  assert.equal(verifyEvent({ ...e, content: "hellO" }), false);
  assert.equal(verifyEvent({ ...e, tags: [["t", "y"]] }), false);
  assert.equal(verifyEvent({ ...e, sig: e.sig.replace(/^./, (c) => (c === "0" ? "1" : "0")) }), false);
  assert.equal(verifyEvent({ ...e, pubkey: boardPublicKey(newBoardKey()) }), false);
  assert.equal(matches({ kinds: [1], "#t": ["x"] }, e), true);
  assert.equal(matches({ kinds: [1], "#t": ["y"] }, e), false);
  assert.equal(matches({ authors: [e.pubkey], since: e.created_at + 1 }, e), false);
});

test("relay and pool: publish to two relays, read once, survive one relay down", async () => {
  const pool = new RelayPool([relayA.url, relayB.url, "ws://127.0.0.1:9"]); // the last one is down
  assert.equal(await pool.ready(), true);
  await wait(200);
  const sk = newBoardKey();
  const seen = [];
  const close = pool.subscribe([{ kinds: [KIND.REQUEST], "#t": ["probe"] }], (e) => seen.push(e.id));
  const e = signEvent(sk, { kind: KIND.REQUEST, tags: [["t", "probe"]], content: "{}" });
  const accepted = await pool.publish(e);
  assert.ok(accepted.length >= 1);
  await wait(300);
  assert.deepEqual(seen, [e.id]); // two relays, one delivery
  const stored = await pool.query([{ ids: [e.id] }]);
  assert.equal(stored.length, 1);
  close();
  pool.close();
});

test("relay: refuses bad signatures, foreign kinds, expired events; replaces addressable ones", async () => {
  const ws = new WebSocket(relayA.url);
  await new Promise((r) => (ws.onopen = r));
  const replies = [];
  ws.onmessage = (m) => replies.push(JSON.parse(m.data));
  const sk = newBoardKey();
  const good = signEvent(sk, { kind: KIND.REQUEST, tags: [], content: "{}" });
  ws.send(JSON.stringify(["EVENT", { ...good, content: "{ }" }]));
  ws.send(JSON.stringify(["EVENT", signEvent(sk, { kind: 1, content: "spam" })]));
  ws.send(JSON.stringify(["EVENT", signEvent(sk, { kind: KIND.REQUEST, tags: [["expiration", "1"]], content: "{}" })]));
  const older = signEvent(sk, { kind: KIND.ANNOUNCE, tags: [["d", "x"]], content: "1", created_at: Math.floor(Date.now() / 1000) - 10 });
  const newer = signEvent(sk, { kind: KIND.ANNOUNCE, tags: [["d", "x"]], content: "2" });
  ws.send(JSON.stringify(["EVENT", newer]));
  ws.send(JSON.stringify(["EVENT", older]));
  await wait(300);
  const oks = replies.filter((r) => r[0] === "OK");
  assert.equal(oks[0][2], false);
  assert.match(oks[0][3], /bad id or signature/);
  assert.equal(oks[1][2], false);
  assert.match(oks[1][3], /board events only/);
  assert.equal(oks[2][2], false);
  assert.match(oks[2][3], /expired/);
  assert.equal(oks[3][2], true);
  assert.match(oks[4][3], /newer version/);
  ws.send(JSON.stringify(["REQ", "s1", { kinds: [KIND.ANNOUNCE], authors: [good.pubkey] }]));
  await wait(200);
  const got = replies.filter((r) => r[0] === "EVENT" && r[1] === "s1").map((r) => r[2].content);
  assert.deepEqual(got, ["2"]);
  ws.close();
});

test("relay: persists to a file and reloads it", async () => {
  const file = `/tmp/tidelock-relay-${process.pid}.jsonl`;
  const r1 = await startRelay({ port: 0, file });
  const pool = new RelayPool([r1.url]);
  await pool.ready();
  const e = signEvent(newBoardKey(), { kind: KIND.REQUEST, content: "{}" });
  await pool.publish(e);
  pool.close();
  r1.close();
  const r2 = await startRelay({ port: 0, file });
  assert.equal(r2.size(), 1);
  r2.close();
});

test("messages: announce, request, quote, take, locked round-trip with every check", async () => {
  const evmKey = generatePrivateKey();
  const evm = privateKeyToAccount(evmKey);
  const signEvm = (message) => evm.signMessage({ message });
  const resolverBoard = newBoardKey();
  const userBoard = newBoardKey();

  const ann = await makeAnnounce({
    boardSecret: resolverBoard, boardKey: boardPublicKey(resolverBoard), signEvm, evm: evm.address, ice: ICE("r"), market,
    markets: [{ token: TOKEN, symbol: "ETH", decimals: 18, sell: { pricePerRoot: "1000", minRoot: "1", maxRoot: "100" }, buy: null }],
  });
  assert.ok(ann.tags.some((t) => t[0] === "t" && t[1] === marketTag(market)));
  const a = await readAnnounce(ann, market, HRP);
  assert.ok(a);
  assert.equal(await readAnnounce(ann, { ...market, evmChainId: 1 }, HRP), null); // another market
  // someone else's board key cannot claim this EVM address
  const impostor = signEvent(newBoardKey(), { kind: KIND.ANNOUNCE, tags: ann.tags, content: ann.content });
  assert.equal(await readAnnounce(impostor, market, HRP), null);
  const announces = new Map([[evm.address.toLowerCase(), a]]);

  const reqEv = makeRequest(userBoard, {
    side: "sell", rootAmount: "50", userIce: ICE("u"), userEvm: "0x2222222222222222222222222222222222222222", token: TOKEN, ...market, hashLock: "cd".repeat(32),
  });
  const req = readRequest(reqEv, market, HRP);
  assert.ok(req);
  assert.equal(req.id, reqEv.id);
  assert.equal(readRequest(reqEv, { ...market, escrow: TOKEN }, HRP), null);

  const qEv = await makeQuote({ boardSecret: resolverBoard, signEvm, request: req, resolverEvm: evm.address, resolverIce: ICE("r"), tokenAmount: 50000n });
  const { quote, problem } = await readQuote(qEv, req, announces, HRP);
  assert.equal(problem, null);
  assert.equal(quote.tokenAmount, "50000");
  // a quote for other terms, or from an unregistered resolver, or published with another key, is refused
  const otherReq = { ...req, id: "ef".repeat(32) };
  assert.match((await readQuote(qEv, otherReq, announces, HRP)).problem, /requestId/);
  assert.match((await readQuote(qEv, req, new Map(), HRP)).problem, /registry/);
  const reposted = signEvent(newBoardKey(), { kind: KIND.QUOTE, tags: qEv.tags, content: qEv.content });
  assert.match((await readQuote(reposted, req, announces, HRP)).problem, /board key/);
  const tampered = JSON.parse(qEv.content);
  tampered.tokenAmount = "60000";
  const forged = signEvent(resolverBoard, { kind: KIND.QUOTE, tags: qEv.tags, content: JSON.stringify(tampered) });
  assert.match((await readQuote(forged, req, announces, HRP)).problem, /signature/);

  const tEv = makeTake(userBoard, { request: req, quote, lockId: "0x" + "aa".repeat(32) });
  assert.equal(readTake(tEv, req, quote).lockId, "aa".repeat(32));
  assert.equal(readTake(makeTake(newBoardKey(), { request: req, quote, lockId: "aa".repeat(32) }), req, quote), null); // not the requester
  const lEv = makeLocked(resolverBoard, { request: req, quote, lockId: "bb".repeat(32) });
  assert.equal(readLocked(lEv, req, quote).lockId, "bb".repeat(32));
  assert.equal(readLocked(makeLocked(userBoard, { request: req, quote, lockId: "bb".repeat(32) }), req, quote), null);
});
