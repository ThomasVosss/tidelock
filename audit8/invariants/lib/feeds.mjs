// Local HTTP price feeds (in-process, port 0) whose answers a test sets at will.
import { createServer } from "node:http";

export async function feed(initial) {
  const f = { body: initial, hits: 0 };
  const server = createServer((req, res) => {
    f.hits++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(typeof f.body === "function" ? f.body() : f.body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${server.address().port}/price`;
  f.close = () => server.close();
  return f;
}
