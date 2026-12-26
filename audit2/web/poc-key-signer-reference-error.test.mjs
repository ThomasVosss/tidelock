// keySigner (src/client/swap.mjs) reads `cfg.ice.minRelays`, but `cfg` is not defined in that module:
// it was copied from createMarket. In Node it throws a ReferenceError; in the esbuild bundle the
// page's own `cfg` is renamed by the minifier, so the reference stays a free global and throws too.
// Every use of the in-tab test key fails: a sale cannot lock, and on a purchase the user's tokens
// are locked but the page can never claim the ROOT (or refund an IceRoot lock): the user waits for
// the token refund after 8 h while the resolver's ROOT lock expires. No test in test/ calls it.
//
// This PoC asserts the bad behaviour; it fails once the fix is in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { keySigner } from "../../src/client/swap.mjs";

const root = new URL("../..", import.meta.url).pathname;

test("keySigner throws ReferenceError: cfg is not defined", () => {
  const ice = { account: async () => ({}), buildContext: async () => ({}) };
  assert.throws(() => keySigner({ core: {}, chain: {}, key: { address: "tice1x" }, ice, iceAll: [ice] }), (e) => e instanceof ReferenceError && /cfg is not defined/.test(e.message));
});

test("the page bundle built from this source keeps a free `cfg` reference in keySigner", async () => {
  const r = await build({ entryPoints: [`${root}web/app.mjs`], bundle: true, minify: true, format: "iife", target: ["es2022"], write: false, logLevel: "silent" });
  const js = r.outputFiles[0].text;
  assert.ok(js.includes("cfg.ice.minRelays"), "free reference present");
  assert.ok(!/\b(?:var|let|const)\s+cfg\b|[,{;]cfg=/.test(js), "nothing named cfg is declared in the bundle");
});
