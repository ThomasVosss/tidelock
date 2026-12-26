// Seeded randomness for the fuzzers. Every random choice of a run comes from one of these, so a run
// is reproduced from its seed (or, exactly, from its recorded trace).

export function rng(seed) {
  let s = seed >>> 0 || 0x9e3779b9;
  const next = () => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), // inclusive
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    weighted: (pairs) => {
      // [[weight, value], ...]
      const total = pairs.reduce((a, [w]) => a + w, 0);
      let x = next() * total;
      for (const [w, v] of pairs) if ((x -= w) < 0) return v;
      return pairs[pairs.length - 1][1];
    },
    hex: (bytes = 32) => Array.from({ length: bytes }, () => Math.floor(next() * 256).toString(16).padStart(2, "0")).join(""),
  };
  return r;
}

/** A 32-bit seed for run `i` of a campaign with base seed `base`. */
export const runSeed = (base, i) => (Math.imul((base >>> 0) ^ 0x85ebca6b, 0xc2b2ae35) + Math.imul(i + 1, 0x27d4eb2f)) >>> 0;
