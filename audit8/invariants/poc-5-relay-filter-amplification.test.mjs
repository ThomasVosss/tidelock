// PoC 5 (Low). The board relay bounds the number of REQ messages, subscriptions and filters, but
// not the length of a filter's value lists. matches() runs Array.includes over them for every
// stored event (on a REQ) and, for every live subscription, on every event anyone publishes. A
// 17 KiB REQ holds ten filters of 320 values; one address may keep 20 connections x 20 such
// subscriptions. Each published event then costs the relay millions of string comparisons on its
// one thread, so a few addresses holding subscriptions and a few publishing make a relay slow for
// everyone (the board then runs on the other relays: delay, no loss).
// Asserts the amplification on r10 (patch 05 refuses value lists longer than 64 and REQs with more
// than 256 values in all).
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startRelay } from "../../src/relay/server.mjs";
import { newBoardKey, signEvent } from "../../src/board/nostr.mjs";
import { KIND, TOPIC } from "../../src/board/events.mjs";

async function client(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  return ws;
}
const req = (ws, sid, filters) => new Promise((resolve) => {
  const on = (raw) => {
    const m = JSON.parse(raw.toString());
    if ((m[0] === "EOSE" || m[0] === "CLOSED") && m[1] === sid) {
      ws.off("message", on);
      resolve(m[0]);
    }
  };
  ws.on("message", on);
  ws.send(JSON.stringify(["REQ", sid, ...filters]));
});
async function publishAll(ws, events) {
  const t0 = performance.now();
  await new Promise((resolve) => {
    let n = 0;
    const on = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m[0] === "OK" && ++n === events.length) {
        ws.off("message", on);
        resolve();
      }
    };
    ws.on("message", on);
    for (const e of events) ws.send(JSON.stringify(["EVENT", e]));
  });
  return (performance.now() - t0) / events.length;
}

test("long filter value lists multiply the relay's cost of every published event", async () => {
  const relay = await startRelay({ port: 0 });
  try {
    const key = newBoardKey();
    const exp = String(Math.floor(Date.now() / 1000) + 3600);
    const mk = (i) => signEvent(key, { kind: KIND.REQUEST, tags: [["t", TOPIC], ["t", `m${i}`], ["e", i.toString(16).padStart(64, "0")], ["expiration", exp]], content: `{"v":1,"i":${i}}` });
    const pub = await client(relay.url);
    const before = await publishAll(pub, Array.from({ length: 50 }, (_, i) => mk(i)));
    // 3 connections x 20 subscriptions (60 REQs: one minute of one address's REQ budget).
    const values = Array.from({ length: 320 }, (_, i) => String.fromCharCode(97 + (i % 26)) + (i % 10));
    const filters = Array.from({ length: 10 }, () => ({ "#t": values }));
    assert.ok(JSON.stringify(["REQ", "s00", ...filters]).length < 17 * 1024);
    const subs = [];
    for (let c = 0; c < 3; c++) {
      const ws = await client(relay.url);
      subs.push(ws);
      for (let s = 0; s < 20; s++) assert.equal(await req(ws, `s${c}${s}`, filters), "EOSE", "accepted");
    }
    const after = await publishAll(pub, Array.from({ length: 50 }, (_, i) => mk(1000 + i)));
    const full = ((after - before) * 400) / 60; // 20 connections x 20 subscriptions, one address
    console.log(`per published event: ${before.toFixed(2)} ms with no subscription, ${after.toFixed(2)} ms with 60 long-list subscriptions; ` +
      `one address's full allowance (400) adds about ${full.toFixed(1)} ms per event, ${(full * 333 / 1000).toFixed(1)} s of CPU per second at the relay's own total event budget`);
    assert.ok(after > before * 1.1, "long-list subscriptions add to the cost of every event, linearly in their number");
    for (const ws of subs) ws.close();
    pub.close();
  } finally {
    relay.close();
  }
});
