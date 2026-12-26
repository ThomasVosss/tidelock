// PoC (F-6, r2 only): keySigner reads `cfg`, which is not defined in src/client/swap.mjs. Every call
// throws a ReferenceError (in Node, and in a fresh esbuild bundle, which renames the page's own
// `cfg`): the in-tab test key cannot lock, claim or refund. Fixed on r3 (R-12).
import { test } from "node:test";
import assert from "node:assert/strict";
import { keySigner } from "../../src/client/swap.mjs";

test("keySigner throws ReferenceError: cfg is not defined", () => {
  assert.throws(() => keySigner({ core: {}, chain: {}, key: { address: "x" }, ice: {} }), /cfg is not defined/);
});
