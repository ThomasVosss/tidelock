// HTTP reference-feed manipulation. prices() fetches a single JSON number (pricePerRoot) from one
// endpoint and quotes sell=ref*(1-spread), buy=ref*(1+spread). There is NO sanity bound, NO median
// of several sources, NO TWAP and NO staleness/jump check. If that endpoint is a thin DEX spot (or
// anything the attacker can nudge), the attacker moves ref for one block and transacts against the
// moved quote.
//
// Numbers below: a resolver on a 2% spread; attacker lifts the feed by delta for the moment of its
// quote, sells ROOT into the inflated buy-side (resolver pays ref*(1+spread) too much), then the
// feed reverts. Profit per unit notional = delta - spread (when delta > spread). The resolver has
// no defence in the current code.
const spread = 0.02;
console.log("Reference-feed push vs resolver loss (per unit of notional transacted):");
console.log("feed push   resolver overpay (sell ROOT into it)   attacker net (minus 2% spread)");
for (const delta of [0.01, 0.03, 0.05, 0.10, 0.25, 0.50]) {
  const overpay = delta;                 // resolver pays delta extra per unit vs true price
  const net = delta - spread;            // attacker clears the spread it crosses
  console.log(`${(delta*100).toFixed(0).padStart(5)}%      ${(overpay*100).toFixed(1).padStart(6)}%                          ${(net*100).toFixed(1).padStart(6)}%  ${net>0?"(profit)":""}`);
}
console.log(`\nA thin DEX pool is moved by O(trade/depth). Moving a $30k-depth pool 5% costs ~ a few %`);
console.log(`slippage on a small size; against a book sized at maxRoot per lock the attacker can take`);
console.log(`the whole 'buy' side of that quote at the inflated price. One block of manipulation per`);
console.log(`quote, repeatable. With fixed pricing the same adverse selection happens for free whenever`);
console.log(`the true price has moved past the stale fixed price by more than the spread.`);
