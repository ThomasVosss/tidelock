// web/dist is not the build of this source: its app.js predates the round-1 fixes (no fee ceiling
// H-4, no relay status validation M-1, the old purchase "Done" rule H-2...). Its SHA256SUMS was
// written by the same old build, so the documented check ("cat web/dist/SHA256SUMS", compare with
// the published copy) passes while the page that would be published is the unfixed one.
//
// This PoC asserts the bad behaviour; it fails once web/dist is rebuilt from the source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../..", import.meta.url).pathname;
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

test("the shipped web/dist differs from a build of the source, and its own SHA256SUMS hides it", () => {
  const out = join(mkdtempSync(join(tmpdir(), "a2-dist-")), "dist");
  execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, `${root}web/config/testnet-sepolia.json`, out], { stdio: "ignore" });
  // The shipped folder is self-consistent...
  for (const line of readFileSync(`${root}web/dist/SHA256SUMS`, "utf8").trim().split("\n")) {
    const [h, f] = line.split(/\s+/);
    assert.equal(sha(`${root}web/dist/${f}`), h, `${f} matches the shipped SHA256SUMS`);
  }
  // ...the build is reproducible...
  const out2 = join(mkdtempSync(join(tmpdir(), "a2-dist-")), "dist");
  execFileSync(process.execPath, [`${root}scripts/build-web.mjs`, `${root}web/config/testnet-sepolia.json`, out2], { stdio: "ignore" });
  assert.equal(sha(join(out, "app.js")), sha(join(out2, "app.js")));
  // ...but it is not this source.
  assert.notEqual(sha(`${root}web/dist/app.js`), sha(join(out, "app.js")));
  const shipped = readFileSync(`${root}web/dist/app.js`, "utf8");
  const fresh = readFileSync(join(out, "app.js"), "utf8");
  for (const fix of ["is above the ceiling", "unusable status", "the draft does not state its fee"]) {
    assert.ok(fresh.includes(fix), `source build has: ${fix}`);
    assert.ok(!shipped.includes(fix), `shipped page lacks: ${fix}`);
  }
});
