// How large a single frame a board relay can make the resolver accept (Node 22 WebSocket client).
// node audit3/ops/load/ws-frame-limit.mjs <MB>   (64 and 120 are accepted; about 128 is the limit)
import ws from "ws";
const WSS = ws.WebSocketServer ?? ws.Server;
const size = Number(process.argv[2] ?? 64) * 1024 * 1024;
const wss = new WSS({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.on("listening", r));
wss.on("connection", (s) => {
  s.on("message", () => {
    // one NOTICE frame of `size` bytes
    s.send(JSON.stringify(["NOTICE", "A".repeat(size)]));
  });
});
const c = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
const t0 = performance.now();
c.onopen = () => c.send("hi");
c.onmessage = (m) => {
  console.log("got", m.data.length, "bytes in", Math.round(performance.now() - t0), "ms; rss MB", Math.round(process.memoryUsage().rss / 1e6));
  process.exit(0);
};
c.onerror = (e) => { console.log("error", e.message); process.exit(1); };
c.onclose = (e) => { console.log("closed", e.code, e.reason); process.exit(1); };
