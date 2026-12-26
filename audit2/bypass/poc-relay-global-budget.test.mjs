// MEDIUM: the relay's total event budget (M-7 fix, 3 000 a minute for all clients together) is
// charged before an event is even parsed as an event: `++budget(ip).events > ... || ++total.events
// > ...` runs before verifyEvent(). 25 client addresses x 120 junk messages (`["EVENT", {}]`, no key,
// no signature, no proof of work) use the whole minute's budget, and the relay then refuses every
// honest event: requests, quotes, TAKEs, announcements. Repeated each minute this takes the relay
// off the board; addresses are cheap (an IPv6 /64, a small botnet, or 25 cloud instances).
// src/relay/server.mjs lines 152-155.
import { test } from "node:test";
import assert from "node:assert/strict";
import ws from "ws";
import { startRelay } from "../../src/relay/server.mjs";
import { newBoardKey, signEvent } from "../../src/board/nostr.mjs";

const open = (url, localAddress) => new Promise((resolve, reject) => {
  const c = new ws(url, { localAddress });
  c.once("open", () => resolve(c));
  c.once("error", reject);
});
const send = (c, msg) => new Promise((resolve) => {
  c.once("message", (m) => resolve(JSON.parse(m.toString())));
  c.send(JSON.stringify(msg));
});

test("junk from 25 addresses uses the relay's total budget; honest signed events are refused", async () => {
  const relay = await startRelay({ port: 0 });
  const conns = [];
  try {
    for (let i = 2; i < 27; i++) {
      const c = await open(relay.url, `127.0.0.${i}`);
      conns.push(c);
      for (let k = 0; k < 120; k++) c.send(JSON.stringify(["EVENT", { junk: k }]));
    }
    await new Promise((r) => setTimeout(r, 1500));
    const honest = await open(relay.url, "127.0.0.200");
    conns.push(honest);
    const ev = signEvent(newBoardKey(), { kind: 8171, tags: [["t", "tidelock"]], content: JSON.stringify({ v: 1 }) });
    const reply = await send(honest, ["EVENT", ev]);
    assert.deepEqual(reply.slice(0, 3), ["OK", ev.id, false]);
    assert.match(reply[3], /rate-limited/);
    console.log("honest event refused:", reply[3]);
  } finally {
    for (const c of conns) c.terminate();
    relay.close();
  }
});
