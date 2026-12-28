import { test } from "node:test";
import assert from "node:assert/strict";
import { withLogWindow } from "../src/evm.mjs";
const fake = (tip) => { const calls = []; return { calls, getBlockNumber: async () => tip, getContractEvents: async (a) => { calls.push(a); return [a.fromBlock]; }, other: 7 }; };
test("lookback clamps an old fromBlock and leaves toBlock open", async () => {
  const f = fake(100000n); const p = withLogWindow(f, { lookback: 5000 });
  await p.getContractEvents({ fromBlock: 10n });
  assert.equal(f.calls[0].fromBlock, 95000n); assert.equal(f.calls[0].toBlock, undefined); assert.equal(p.other, 7);
});
test("a recent fromBlock is kept", async () => {
  const f = fake(100000n); const p = withLogWindow(f, { lookback: 5000 });
  await p.getContractEvents({ fromBlock: 99000n, toBlock: 99990n });
  assert.equal(f.calls[0].fromBlock, 99000n);
});
test("chunks cover the range exactly, last chunk open", async () => {
  const f = fake(1000n); const p = withLogWindow(f, { lookback: 250, chunk: 100 });
  const r = await p.getContractEvents({ fromBlock: 0n });
  assert.deepEqual(f.calls.map(c => [c.fromBlock, c.toBlock]), [[750n, 849n], [850n, 949n], [950n, undefined]]);
  assert.equal(r.length, 3);
});
test("no options: the client is returned as is", () => { const f = fake(1n); assert.equal(withLogWindow(f), f); });
