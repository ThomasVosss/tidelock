// Writes every counterexample trace in results/*.json to counterexamples/<run>-<property>.txt.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
const dir = new URL("./results/", import.meta.url).pathname;
const out = new URL("./counterexamples/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
let n = 0;
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  for (const x of JSON.parse(readFileSync(dir + f, "utf8"))) {
    const vs = x.kind === "bound" ? x.counterexample ?? {} : x.violations ?? {};
    for (const [prop, v] of Object.entries(vs)) {
      if (!v.trace) continue;
      const head = `${x.id}: ${x.what}\nproperty violated: ${prop}${x.kind === "bound" ? `\nsmallest violating ${x.param}: ${x.firstViolation} s (holds at ${x.holdsUpTo} s)` : ""}\n\n`;
      writeFileSync(`${out}${x.id}-${prop}.txt`, head + v.trace + "\n");
      n++;
    }
  }
}
console.log(`${n} counterexamples written to ${out}`);
