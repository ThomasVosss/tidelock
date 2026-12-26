// Preload for one process with a skewed clock: node --import ./skew.mjs <script>. SKEW_MS (signed)
// is added to every reading of the wall clock (Date.now, new Date()). Timers are not affected.
const off = Number(process.env.SKEW_MS ?? 0);
const RealDate = globalThis.Date;
const realNow = RealDate.now.bind(RealDate);
class SkewedDate extends RealDate {
  constructor(...a) {
    if (a.length === 0) super(realNow() + off);
    else super(...a);
  }
  static now() {
    return realNow() + off;
  }
}
globalThis.Date = SkewedDate;
