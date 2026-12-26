// Replays one resolver run verbosely: node audit2/fuzz/tools/replay-resolver.mjs <seed | case.json>
import { readFileSync } from "node:fs";
import { genRun, runTrace } from "../lib/resolver-world.mjs";
const arg = process.argv[2];
const run = /^\d+$/.test(arg) ? genRun(Number(arg)) : JSON.parse(readFileSync(arg, "utf8")).run;
if (process.argv[3] === "steps") for (const s of run.steps) console.log(JSON.stringify(s));
const res = await runTrace(run, { verbose: true });
console.log(JSON.stringify(res, null, 1));
process.exit(0);
