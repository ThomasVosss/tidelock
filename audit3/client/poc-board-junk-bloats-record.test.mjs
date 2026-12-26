// A board relay's junk answers to a request grow the stored swap record without bound: every event
// that matches the request's filter but is not a valid quote adds a line to rec.problems, which
// take() saves with the swap and nothing ever prunes. A few hundred kilobytes per swap fill the
// origin's storage after a few swaps, and from then on every save fails silently (see
// poc-save-failure-ignored).
//
// Run: node --test audit3/client/poc-board-junk-bloats-record.test.mjs   (local port 18962)
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RelayPool } from "../../src/board/nostr.mjs";
import { KIND } from "../../src/board/events.mjs";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const PORT = 18961;

test("junk quotes from one relay bloat the saved swap record", { timeout: 120_000 }, async () => {
  const { requestQuotes } = await import("../../src/client/swap.mjs");
  // The hostile relay runs in its own thread, as a remote relay would.
  const relay = new Worker(`
    const { parentPort } = require("node:worker_threads");
    (async () => {
      const ws = require(${JSON.stringify(require.resolve("ws"))});
      const { signEvent, newBoardKey } = await import(${JSON.stringify(new URL("../../src/board/nostr.mjs", import.meta.url).href)});
      const key = newBoardKey();
      const wss = new ws.Server({ port: ${PORT + 1} }, () => parentPort.postMessage("up"));
      wss.on("connection", (sock) => {
        let sub = null, requestId = null;
        sock.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg[0] === "REQ" && msg[2] && msg[2]["#e"]) [sub, requestId] = [msg[1], msg[2]["#e"][0]];
          if (msg[0] !== "EVENT") return;
          sock.send(JSON.stringify(["OK", msg[1].id, true, ""]));
          if (!sub) return;
          // Junk answers to the request: signed, matching the filter, not quotes.
          for (let i = 0; i < 2000; i++) sock.send(JSON.stringify(["EVENT", sub, signEvent(key, { kind: ${KIND.QUOTE}, tags: [["e", requestId]], content: JSON.stringify({ v: 1, n: i }) })]));
        });
      });
    })();
  `, { eval: true });
  await new Promise((r) => relay.once("message", r));
  const pool = new RelayPool([`ws://127.0.0.1:${PORT + 1}`]);
  await pool.ready(5000);
  const m = { market: { escrow: "0x" + "2".repeat(40), evmChainId: 1, iceGenesis: "cd".repeat(32) }, hrp: "tice", pool, resolvers: () => [], risk: null, requestPowBits: 0, maxQuoteDeviationBps: 100 };
  const rec = await requestQuotes(m, { side: "sell", token: "0x" + "e".repeat(40), rootAmount: "1000", userIce: `tice1${"q".repeat(58)}`, userEvm: "0x" + "1".repeat(40), waitMs: 15000 });
  pool.close();
  await relay.terminate();
  const size = JSON.stringify(rec).length;
  console.log(`record after one request: ${rec.problems.length} problems, ${Math.round(size / 1024)} KiB of JSON to be saved with the swap`);
  assert.ok(rec.problems.length >= 1000 && size > 100_000, "one request's record carries every junk event");
});
