// Value of the free option a quote grants, under a GBM volatility model for a small-cap token.
//
// A taker takes a quote at a fixed price (strike K = the quoted ROOT price) and can decide, up to
// horizon T, whether to complete. A rational taker completes only when the move is in its favour by
// more than its own costs, and walks away otherwise. The resolver's expected loss per quote is the
// value of that option; its only compensation is the spread it quoted. We compare the two.
//
//   Horizons modelled:
//     Tclassic = resolver lock (evmShort/iceShort = 3 h): the textbook HTLC free option, the taker
//               having already committed its first lock, choosing whether to claim.
//     Tstale   = withhold window (quoteTtl + orderLockWindow, here up to ~0.4 h) PLUS the pre-signed
//               first lock held back for hours PLUS the 3 h resolver lock. With the current code a
//               TAKE can be honoured validUntil+orderLockWindow late and the first lock can be
//               withheld arbitrarily (see poc-free-option-*), so we show 3 h, 6 h and 9 h.
//
// Run: node audit2/economic/sim-free-option.mjs
const YEAR_H = 24 * 365;
const SQRT = Math.sqrt;

// Closed-form ATM one-sided option value as a fraction of notional (Bachelier/BS ATM approx):
//   call_ATM / S ≈ 0.4 * sigma * sqrt(T).  Exact BS ATM: 2*N(sigma√T/2)-1.
function phi(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }
function erf(x) { // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x < 0 ? -y : y;
}
function bsAtmOneSided(sigmaAnn, Th) {
  const s = sigmaAnn * SQRT(Th / YEAR_H);
  return 2 * phi(s / 2) - 1; // ATM straddle = 2*call; one side = call
}

// Monte-Carlo: the taker observes the price at the single optimal moment? In practice it can submit
// at any instant in [0,T]; the option is American-style on the running max favourable move. We bound
// it two ways: (a) European at T (lower bound), (b) running-extremum over the path (upper bound,
// "lookback": the taker picks the best instant), both net of a cost c (its gas+fees as a fraction).
function mc(sigmaAnn, Th, costFrac, paths = 40000, steps = 180) {
  const dt = (Th / YEAR_H) / steps;
  const drift = -0.5 * sigmaAnn * sigmaAnn * dt;
  const vol = sigmaAnn * SQRT(dt);
  let euro = 0, look = 0;
  for (let p = 0; p < paths; p++) {
    let x = 0, best = 0; // x = log return
    for (let i = 0; i < steps; i++) {
      // Box-Muller
      const u1 = Math.random() || 1e-12, u2 = Math.random();
      const z = SQRT(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      x += drift + vol * z;
      const gain = Math.exp(x) - 1; // favourable = price rose for a seller-at-fixed-K? symmetric; use |.|
      if (gain > best) best = gain; // taker exercises at the running best favourable instant
    }
    const eGain = Math.exp(x) - 1;
    euro += Math.max(eGain - costFrac, 0);
    look += Math.max(best - costFrac, 0);
  }
  return { euro: euro / paths, look: look / paths };
}

const sigmas = [1.0, 1.5, 2.0]; // 100/150/200% annualised
const horizons = [["3h (resolver lock only)", 3], ["6h (withheld first lock)", 6], ["9h (withheld + 3h lock)", 9]];
const costFrac = 0.002; // taker's own gas+ice fees as a fraction of a ~1000-ROOT notional (generous)

console.log(`Resolver spread (default config): sell 98e12 / buy 102e12 per ROOT => ~2.0% each side.\n`);
console.log("Expected resolver loss per quote = option value handed to the taker, as % of notional:");
console.log("sigma  horizon".padEnd(34), "BS-ATM   MC-European   MC-optimal(lookback)");
for (const sig of sigmas) {
  for (const [label, Th] of horizons) {
    const bs = bsAtmOneSided(sig, Th);
    const { euro, look } = mc(sig, Th, costFrac);
    const row = `${(sig * 100).toFixed(0)}%  ${label}`.padEnd(34);
    console.log(row, `${(bs * 100).toFixed(2)}%`.padStart(6), `  ${(euro * 100).toFixed(2)}%`.padStart(10), `   ${(look * 100).toFixed(2)}%`.padStart(10));
  }
}
console.log(`\nReading: when the "optimal" column exceeds the ~2% spread, a taker who only completes`);
console.log(`favourable swaps extracts more than the resolver earns -> the resolver loses on net flow.`);
