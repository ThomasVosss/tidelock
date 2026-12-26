// Replays the client fuzz cases that the round-2 client fuzzer (audit2/fuzz/client-fuzz.test.mjs)
// found against the current code, and prints the violation each one shows.
import { readFileSync } from "node:fs";
// Usage: node audit3/client/replay-fuzz-cases.mjs [cases...]  (default: every file in fuzz-cases/)
import { readdirSync } from "node:fs";
const lib = new URL("../../audit2/fuzz/lib/client-world.mjs", import.meta.url).href;
const dir = new URL("./fuzz-cases/", import.meta.url).pathname;
const files = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => dir + f);
const { runTrace } = await import(lib);
for (const f of files) {
  const { kind, run } = JSON.parse(readFileSync(f, "utf8"));
  const res = await runTrace(run);
  console.log(f.split("/").pop(), "| wanted", kind, "| got", JSON.stringify(res.violations).slice(0, 400));
}
process.exit(0);
