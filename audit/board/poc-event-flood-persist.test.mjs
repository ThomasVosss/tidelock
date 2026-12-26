// PoC: the event rate limit (RATE_EVENTS_PER_MINUTE = 120) is tracked PER CONNECTION (on `c.count`,
// reset in `c.window`). There is no global or per-IP event budget. Combined with the X-Forwarded-For
// connection-cap bypass (see poc-xff-spoof.test.mjs), one host opens N connections and writes 120*N
// events/min. Every accepted non-ephemeral event is also APPENDED to the persistence file
// (`persist(e)`) with no cap between the 10-minute compactions, so the on-disk JSONL grows one line
// per event — a disk-exhaustion path independent of the 50_000 in-memory cap.
//
// This test shows (1) a single connection is capped at 120 accepted events, and (2) a second
// connection immediately gets its own fresh 120 budget, and (3) the persistence file grows by one
// line per accepted event.
import { test } from "node:test";
import assert from "node:assert/strict";
import ws from "ws";
import { readFileSync } from "node:fs";
import { startRelay } from "../../src/relay/server.mjs";
import { signEvent, newBoardKey } from "../../src/board/nostr.mjs";
import { KIND } from "../../src/board/events.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = (url) => new Promise((res) => { const c = new ws(url); c.on("error", () => {}); c.on("open", () => res(c)); });

async function floodOnce(url) {
  const c = await open(url);
  let ok = 0;
  c.on("message", (m) => { const a = JSON.parse(m); if (a[0] === "OK" && a[2]) ok++; });
  for (let i = 0; i < 200; i++) c.send(JSON.stringify(["EVENT", signEvent(newBoardKey(), { kind: KIND.REQUEST, content: "{}" })]));
  await wait(700);
  c.close();
  await wait(100);
  return ok;
}

test("the 120/min event budget is per-connection, and persistence grows one line per event", async () => {
  const file = `/tmp/tidelock-poc-flood-${process.pid}.jsonl`;
  const relay = await startRelay({ port: 0, file });
  try {
    const ok1 = await floodOnce(relay.url);
    const ok2 = await floodOnce(relay.url); // a brand new socket -> a brand new 120 budget

    assert.equal(ok1, 120, `one connection is capped at 120, got ${ok1}`);
    assert.equal(ok2, 120, `a second connection gets its own 120 (no global budget), got ${ok2}`);

    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).length;
    assert.equal(lines, ok1 + ok2, `every accepted event is appended to disk (${lines} lines)`);
  } finally {
    relay.close();
  }
});
