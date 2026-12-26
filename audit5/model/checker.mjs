// Explicit-state search over the model. Every transition advances the tick by one, so the state
// graph is layered by time: breadth-first search keeps one layer's visited set at a time (states
// of different ticks are never equal) and parent pointers for every state, so the first
// counterexample found for each property is a shortest one (fewest ticks), and it is rebuilt by
// replaying the model's own successor function along the recorded choices.
import { buildModel, coreKey, dominates, key, show } from "./model.mjs";

/**
 * Explores every reachable state of `cfg`. Returns:
 *   { states, layers, complete, violations: { name: { count, trace } }, outcomes: { ... } }
 * `stopAt`: stop at the first violation of any of these property names (default: explore all).
 */
export function check(cfg, { stopAt = null, traces = true, log = null } = {}) {
  const m = buildModel(cfg);
  const t0 = Date.now();
  const inits = m.init();
  let layer = [];
  const seen0 = new Map();
  inits.forEach(([, s], i) => {
    const k = key(s);
    if (!seen0.has(k)) {
      seen0.set(k, layer.length);
      layer.push(s);
    }
  });
  // parents[d][j] = index in layer d-1; choices[d][j] = index in next(parent) (or init index at d=0)
  const parents = [null], choices = [Int32Array.from(layer.map((s) => inits.findIndex(([, x]) => key(x) === key(s))))];
  let states = layer.length;
  let subsumed = 0;
  const violations = {};
  const outcomes = {};
  let complete = true;
  let depth = 0;
  while (layer.length) {
    const nextLayer = [];
    const seen = new Map(); // core key -> [indices of states with that core and undominated budgets]
    const par = [], cho = [];
    for (let j = 0; j < layer.length; j++) {
      const s = layer[j];
      if (s.__dead) continue;
      const v = m.verdict(s);
      if (v.final) {
        const o = v.violation ?? "ok";
        outcomes[o] = (outcomes[o] ?? 0) + 1;
        if (v.violation) {
          const rec = (violations[v.violation] ??= { count: 0, at: null });
          rec.count++;
          if (!rec.at) rec.at = [depth, j];
          if (stopAt && stopAt.includes(v.violation)) {
            layer.length = 0;
            break;
          }
        }
        continue;
      }
      const succ = m.next(s);
      for (let i = 0; i < succ.length; i++) {
        const n = succ[i][1];
        const k = coreKey(n);
        const list = seen.get(k);
        if (list) {
          let dominated = false;
          for (const idx of list) {
            const o = nextLayer[idx];
            if (o.__dead) continue;
            if (dominates(o, n)) {
              dominated = true;
              break;
            }
          }
          if (dominated) continue;
          for (const idx of list) {
            const o = nextLayer[idx];
            if (!o.__dead && dominates(n, o)) {
              o.__dead = true;
              subsumed++;
            }
          }
          list.push(nextLayer.length);
        } else seen.set(k, [nextLayer.length]);
        nextLayer.push(n);
        par.push(j);
        cho.push(i);
      }
      if (states + nextLayer.length > cfg.maxStates) {
        complete = false;
        break;
      }
    }
    if (!complete) break;
    if (!nextLayer.length) break;
    parents.push(Int32Array.from(par));
    choices.push(Int32Array.from(cho));
    states += nextLayer.length;
    depth++;
    if (log && depth % 20 === 0) log(`  depth ${depth}: layer ${nextLayer.length}, total ${states}`);
    layer = nextLayer;
  }
  // Rebuild the traces.
  for (const [name, rec] of Object.entries(violations)) {
    if (!traces || !rec.at) continue;
    rec.trace = rebuild(m, cfg, inits, parents, choices, rec.at);
  }
  return { states, subsumed, depth, complete, violations, outcomes, ms: Date.now() - t0 };
}

function rebuild(m, cfg, inits, parents, choices, [d, j]) {
  const path = [];
  let idx = j;
  for (let x = d; x >= 1; x--) {
    path.push(choices[x][idx]);
    idx = parents[x][idx];
  }
  const initChoice = choices[0][idx];
  path.reverse();
  let [label, s] = inits[initChoice];
  const steps = [{ label: `init: ${label}`, state: show(s, cfg) }];
  for (const ch of path) {
    const succ = m.next(s);
    [label, s] = succ[ch];
    steps.push({ label, state: show(s, cfg) });
  }
  return steps;
}

/** A compact text rendering of a trace: only the ticks where something other than time happened. */
export function renderTrace(trace, { all = false } = {}) {
  const lines = [];
  let skipped = 0;
  let prevLabel = null, repeat = 0;
  const flush = () => {
    if (repeat) lines.push(`    ... the same ${repeat} more tick(s) ...`);
    repeat = 0;
  };
  const quiet = (label) => label.replace(/user: (waits|refund step|claim pending|resends the ROOT claim)( \[[^\]]*\])?|resolver: (waits[^|]*|tick error[^|]*|token lock expires too soon: waits)|ice \+[23]u fin (lazy|eager)/g, "").replace(/[| ]/g, "");
  for (const [i, st] of trace.entries()) {
    const interesting = i === 0 || i === trace.length - 1 || quiet(st.label) !== "";
    if (!all && !interesting) {
      flush();
      skipped++;
      prevLabel = null;
      continue;
    }
    if (skipped) lines.push(`    ... ${skipped} tick(s) with nothing but blocks ...`);
    skipped = 0;
    const norm = st.label.replace(/ice \+[023]u/, "ice").replace(/fin \w+/, "");
    if (!all && norm === prevLabel && i !== trace.length - 1) {
      repeat++;
      continue;
    }
    flush();
    prevLabel = norm;
    lines.push(`  ${st.label}`);
    lines.push(`      => ${st.state}`);
  }
  flush();
  return lines.join("\n");
}
