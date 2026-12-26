// HIGH (packaging, r6). The tree has no data/ folder. data/risk-list.json is source (.gitignore keeps
// it: "data/*" then "!data/risk-list.json"), and both the resolver (startResolver reads it at start)
// and the web build (web/app.mjs imports it) need it. Without it the resolver does not start, the page
// cannot be built, and `npm test` fails in every resolver test. A copy made by a tool that honours
// only "data/*" (or by hand, skipping data/ as "local files") drops it.
//
// Run against the frozen tree itself: node --test audit5/regressions/poc-missing-risk-list.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("../..", import.meta.url).pathname;

test("data/risk-list.json is missing, and both the resolver and the page need it", () => {
  assert.match(readFileSync(`${root}.gitignore`, "utf8"), /!data\/risk-list\.json/, "the file is meant to be in the source");
  assert.match(readFileSync(`${root}src/resolver/bot.mjs`, "utf8"), /data\/risk-list\.json/);
  assert.match(readFileSync(`${root}web/app.mjs`, "utf8"), /data\/risk-list\.json/);
  assert.equal(existsSync(`${root}data/risk-list.json`), false, "data/risk-list.json is not in the tree");
});
