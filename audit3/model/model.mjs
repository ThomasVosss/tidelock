// The swap as a finite transition system: two chains with separate clocks, the honest parties'
// software as the state machines of src/client/swap.mjs and src/resolver/bot.mjs, the board, the
// IceRoot relays, and an adversary. One transition is one tick (cfg.Q seconds). See README.md for
// the full list of abstractions; each honest step below names the code it follows.
//
// State: a flat object of small integers. Heights are kept relative to the current IceRoot tip and
// times relative to the current tick, so states that differ only by a translation coincide.

const NONE = 0, PENDING = 1, OPEN = 2, CLAIMED = 3, REFUNDED = 4, REJECTED = 5;
export const LOCK_STATE = ["none", "pending", "open", "claimed", "refunded", "rejected"];

const FIELDS = [
  "t", "lag", "stl", "fsl", "fsm",
  "rs", "rH", "rC", "rX", "rP", "icP", "irP",
  "es", "eE", "eI", "eP", "ecP", "erP",
  "icb", "ecb", "dnU", "dnR", "out",
  "asec", "uSO", "uT", "uRL", "rK", "rD", "rL", "rSec", "rCl", "rCC", "rRC", "bad", "cr",
];
// Keys: one UTF-16 code unit per field (values are small integers), built by one generated call.
const packer = (fields) => new Function("s", `return String.fromCharCode(${fields.map((f) => `s.${f} + 32768`).join(",")});`);
export const key = packer(FIELDS);
/** Environment and adversary resources: more of each never removes a behaviour (subsumption). */
export const BUDGETS = ["stl", "fsl", "icb", "ecb", "dnU", "dnR", "out"];
const CORE = FIELDS.filter((f) => !BUDGETS.includes(f));
export const coreKey = packer(CORE);
/** True if every budget of `a` is at least that of `b`. */
export const dominates = new Function("a", "b", `return ${BUDGETS.map((f) => `a.${f} >= b.${f}`).join(" && ")};`);
const clone = (s) => ({ ...s });

/**
 * Builds the model for one configuration (config.mjs makeConfig).
 * Returns { init(): [[label, state]], next(state): [[label, state]], verdict(state) }.
 */
export function buildModel(c) {
  const sell = c.flow === "sell";
  const advUser = c.adversary === "user";
  const advRes = c.adversary === "resolver";
  const honestUser = !advUser;
  const honestRes = !advRes;
  const R = c.relays;
  // Relays of an honest party: the adversary runs R.adv of them; with no adversary every relay
  // is honest (outages still happen).
  const relaysOf = (party) => {
    const underAttack = (party === "user" && advRes) || (party === "resolver" && advUser);
    return underAttack ? R : { k: R.k, adv: 0, advFirst: false };
  };
  const RU = relaysOf("user"), RR = relaysOf("resolver");
  const maxLag = c.lagMaxU + 3 * c.finStallT + 3 * c.stallT + 3;
  const capLow = -(maxLag + 2);
  const confT = (minConf) => Math.max(0, Math.ceil(((minConf - 1) * 12) / c.Q)); // ticks after inclusion
  const userConfT = confT(c.userMinConf), resConfT = confT(c.resolverMinConf);
  const eICap = Math.max(userConfT, resConfT) + 1;
  const U8 = c.unitBlocks * c.timing.blockSeconds; // nominal seconds per height unit

  // ------------------------------------------------------------------ views of the chains

  const iceView = (s) => {
    if (s.rs === NONE || s.rs === PENDING || s.rs === REJECTED) return null;
    return {
      state: s.rs === OPEN ? "open" : s.rs === CLAIMED ? "claimed" : "refunded",
      H: s.rH, created: s.rC, final: s.rC + s.lag <= 0, expiryFinal: s.rH + s.lag <= 0,
      closedFinal: s.rs !== OPEN && s.rX + s.lag <= 0, secret: s.rs === CLAIMED, real: true,
    };
  };

  /**
   * Agreed reads (readLockAgreed + statusAgreed): every relay must answer the same.
   * Options: the true view (with the tip possibly `staleU` behind), or a throw when an adversarial
   * relay disagrees (free) or every honest relay is out (costs outage budget). With every relay
   * adversarial (adv == k) the adversary may also forge a lock that passes every check.
   */
  function agreed(s, rel, forgeable) {
    const v = iceView(s);
    const out = [];
    const tips = c.staleU > 0 ? [0, -c.staleU] : [0];
    if (rel.adv < rel.k) for (const hi of tips) out.push({ ok: true, lock: v, hi, fin: -s.lag, cost: 0, tag: hi ? "stale-tip" : "" });
    if (rel.adv > 0) {
      out.push({ ok: false, cost: 0, tag: "relay-disagrees" });
      // readLockAgreed returns null (no throw) as soon as one relay answers 404 for the lock
      if (v) out.push({ ok: true, lock: null, hi: 0, fin: -s.lag, cost: 0, tag: "one relay answers 404" });
    } else if (s.out > 0) out.push({ ok: false, cost: 1, tag: "relays-out" });
    if (rel.adv === rel.k) {
      out.push({ ok: true, lock: v, hi: 0, fin: -s.lag, cost: 0, tag: "" });
      if (forgeable) out.push({ ok: true, lock: { state: "open", H: 1e6, created: -1e6, final: true, expiryFinal: false, closedFinal: false, secret: false, real: false }, hi: 0, fin: 0, cost: 0, tag: "forged-lock" });
    }
    return out;
  }

  /**
   * readLockAny: every relay that answers; the first one (in configured order) showing the lock
   * open, else the first answer. An adversarial relay may answer open (with either expiryFinal),
   * claimed or refunded whatever the truth, or not answer.
   */
  function anyRead(s, rel) {
    const v = iceView(s);
    const res = [];
    const advAnswers = rel.adv > 0
      ? [null,
        { state: "open", expiryFinal: false, final: true, real: false, tag: "lie:open,expiryFinal=false" },
        { state: "open", expiryFinal: true, final: true, real: false, tag: "lie:open,expiryFinal=true" },
        { state: "claimed", closedFinal: true, secret: false, real: false, tag: "lie:claimed" },
        { state: "refunded", closedFinal: true, real: false, tag: "lie:refunded" }]
      : [null];
    const pick = (honest, a) => {
      const list = rel.advFirst ? [a, honest] : [honest, a];
      const ok = list.filter(Boolean);
      if (!ok.length) return null;
      return ok.find((x) => x.state === "open") ?? ok[0];
    };
    const seen = new Set();
    const add = (r, cost, tag) => {
      const k = r ? `${r.state}|${r.expiryFinal}|${r.final}|${r.closedFinal}|${r.secret}|${r.real}|${cost}` : `null|${cost}`;
      if (seen.has(k)) return;
      seen.add(k);
      res.push({ lock: r, cost, tag });
    };
    for (const a of advAnswers) add(pick(v, a), 0, a?.tag ?? "");
    if (s.out > 0) for (const a of advAnswers) add(pick(null, a), 1, `relays-out${a ? "," + a.tag : ""}`);
    return res;
  }

  // ------------------------------------------------------------------ initial states

  function init() {
    const base = {
      t: 0, lag: c.lagMaxU, stl: c.stallT, fsl: c.finStallT, fsm: 0,
      rs: NONE, rH: 0, rC: 0, rX: 0, rP: -1, icP: -1, irP: -1,
      es: NONE, eE: 0, eI: 0, eP: -1, ecP: -1, erP: -1,
      icb: c.iceCensT, ecb: c.evmCensT, dnU: honestUser ? c.downT : 0, dnR: honestRes ? c.downT : 0, out: c.outageT,
      asec: 0, uSO: 0, uT: 0, uRL: 0, rK: 0, rD: 0, rL: 0, rSec: 0, rCl: 0, rCC: 0, rRC: 0, bad: 0, cr: 0,
    };
    const out = [];
    const lags = [...new Set([c.lagMinU, c.lagMaxU])];
    for (const lag of lags) {
      if (sell) {
        if (honestUser) {
          // takeQuote: expiry = lowest tip + iceLongBlocks (statusAgreed); the lock is made at once.
          const los = c.staleU > 0 ? [0, -c.staleU] : [0];
          for (const lo of los) {
            const s = { ...base, lag, rs: OPEN, rH: lo + c.iceLongU, rC: 0 };
            // The resolver learns the lock from the TAKE or its 30 s chain search (relay 0) within
            // the quote's window; a lock made too late is refused (handleSell lateBlocks).
            s.rK = 1;
            if (c.firstLockLate) s.rD = 3;
            out.push([`user locks ROOT, expiry tip${lo ? lo : ""}+${c.iceLongU}u, lag ${lag}u${c.firstLockLate ? ", too late for the quote" : ""}`, s]);
            if (c.takeDrop && RR.adv > 0 && RR.advFirst) out.push([`user locks ROOT; TAKE dropped, relay 0 hides the lock: quote released`, { ...s, rK: 0, rD: 3 }]);
          }
        } else {
          // Adversarial seller: any expiry the chain accepts, made at the quote (later is refused).
          for (let x = c.minLockU; x <= c.iceLongU + 6; x += c.advGridStep) {
            out.push([`adversary locks ROOT, expiry tip+${x}u, lag ${lag}u`, { ...base, lag, rs: OPEN, rH: x, rC: 0, rK: 1 }]);
          }
        }
      } else {
        if (honestUser) {
          const s = { ...base, lag, es: OPEN, eE: c.evmLongT, eI: 0, rK: 1 };
          if (c.firstLockDelaySec > 0 && c.firstLockLate) s.rD = 3;
          out.push([`user locks tokens, expiry now+${c.evmLongT}t, lag ${lag}u${c.firstLockLate ? ", too late for the quote" : ""}`, s]);
        } else {
          const lo = Math.max(c.escrowMinT, Math.floor(c.buyNeedSec / c.Q) - 4);
          for (let x = lo; x <= c.evmLongT + 2; x += 1) out.push([`adversary locks tokens, expiry now+${x}t, lag ${lag}u`, { ...base, lag, es: OPEN, eE: x, eI: 0, rK: 1 }]);
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ environment step

  // Pending honest transactions: [field, chain, owner].
  const PEND = sell
    ? [["eP", "evm", "resolver"], ["ecP", "evm", "user"], ["erP", "evm", "resolver"], ["icP", "ice", "resolver"], ["irP", "ice", "user"]]
    : [["rP", "ice", "resolver"], ["icP", "ice", "user"], ["irP", "ice", "resolver"], ["ecP", "evm", "resolver"], ["erP", "evm", "user"]];

  function envSteps(s) {
    const out = [];
    const blocks = [3];
    if (c.slow) blocks.push(2);
    if (s.stl > 0) blocks.push(0);
    for (const b of blocks) {
      // Finality: the finalized height trails the tip by lagMin..lagMax, never goes back, and
      // may freeze (finality stall budget).
      const finOpts = new Map();
      const fOld = -s.lag; // relative to the old tip
      const fLazy = Math.max(fOld, b - c.lagMaxU); // relative to the old tip
      const fEager = Math.max(fOld, b - c.lagMinU);
      finOpts.set(fLazy, ["lazy", 0]);
      if (!finOpts.has(fEager)) finOpts.set(fEager, ["eager", 0]);
      // A finality stall is one interval (fsm: 0 before, 1 during, 2 after): freezing right before
      // an expiry is the adversary's best use of the budget, so one interval loses no strength for
      // the deadline properties and keeps the lag dimension small.
      // The interval starts where it matters: finality within a tick of an open lock's expiry
      // (cfg.finStallAnywhere lets it start at any tick, at a much larger cost).
      const nearExpiry = (s.rs === OPEN && s.rH + s.lag > 0 && s.rH + s.lag <= 3) || c.finStallAnywhere;
      const freezeOk = s.fsl > 0 && (s.fsm === 1 || (s.fsm === 0 && nearExpiry));
      if (freezeOk && !finOpts.has(fOld)) finOpts.set(fOld, ["frozen", 1]);
      else if (s.fsm === 1 && freezeOk && finOpts.has(fOld)) finOpts.set(fOld, [finOpts.get(fOld)[0], 1]);
      for (const [fNew, [ftag, fcost]] of finOpts) {
        const a = clone(s);
        a.t += 1;
        if (b === 0) a.stl -= 1;
        a.fsl -= fcost;
        if (fcost) a.fsm = 1;
        else if (a.fsm === 1) a.fsm = 2;
        a.lag = Math.min(maxLag, b - fNew);
        a.rH = Math.max(capLow, a.rH - b);
        a.rC = Math.max(capLow, a.rC - b);
        a.rX = Math.max(capLow, a.rX - b);
        a.eE = Math.max(-2, a.eE - 1);
        if (a.es === OPEN || a.es === CLAIMED || a.es === REFUNDED) a.eI = Math.min(eICap, a.eI + 1);
        const fOldRel = fOld - b; // the old finalized height, relative to the new tip
        const fNewRel = -a.lag;
        out.push(...inclusions(a, b, fOldRel, fNewRel, `ice +${b}u${b === 0 ? " (stall)" : ""} fin ${ftag}`));
      }
    }
    return out;
  }

  /** Every way the pending honest transactions can be included or held this tick. */
  function inclusions(a0, b, fOldRel, fNewRel, tag) {
    let states = [[tag, a0]];
    for (const [f, chain, owner] of PEND) {
      const next = [];
      for (const [lab, a] of states) {
        if (a[f] < 0) {
          next.push([lab, a]);
          continue;
        }
        const ownerDown = false; // downtime is decided below, in the party step (see README)
        const canInclude = chain === "evm" || b > 0;
        const age = a[f] + (chain === "evm" || b > 0 ? 1 : 0);
        const limit = chain === "evm" ? c.evmDelayT : c.iceDelayT;
        const budget = chain === "evm" ? "ecb" : "icb";
        // hold it
        if (!canInclude || age < limit || ownerDown) {
          const h = clone(a);
          h[f] = Math.min(age, limit);
          next.push([lab, h]);
        } else if (a[budget] > 0) {
          const h = clone(a);
          h[f] = age;
          h[budget] -= 1;
          next.push([`${lab}; ${f} censored`, h]);
        }
        // include it (in an early block of the tick, parent finalized = old, or a late one)
        if (canInclude) {
          const fins = chain === "ice" && fOldRel !== fNewRel ? [fOldRel, fNewRel] : [fNewRel];
          for (const pf of fins) {
            const g = clone(a);
            g[f] = -1;
            const what = apply(g, f, pf);
            next.push([`${lab}; ${f} in block: ${what}`, g]);
          }
        }
      }
      states = next;
    }
    return states;
  }

  /** Applies an included transaction with the chain's rule. `pf`: parent's finalized height (rel). */
  function apply(g, f, pf) {
    const iceLockTx = sell ? null : "rP";
    if (f === "eP") {
      // escrow lock: expiry at least 30 min ahead
      if (g.eE >= c.escrowMinT) {
        g.es = OPEN;
        g.eI = 0;
        return "token lock made";
      }
      g.es = REJECTED;
      return "token lock reverted (BadExpiry)";
    }
    if (f === iceLockTx) {
      if (g.rH >= c.minLockU) {
        g.rs = OPEN;
        g.rC = 0;
        return "ROOT lock made";
      }
      g.rs = REJECTED;
      return "ROOT lock refused (htlc_expiry_too_soon)";
    }
    if (f === "icP") {
      // htlc.rs: claim while the finalized height as of the parent block is below the expiry
      if (g.rs === OPEN && pf < g.rH) {
        g.rs = CLAIMED;
        g.rX = 0;
        return "ROOT claimed";
      }
      return "ROOT claim refused";
    }
    if (f === "irP") {
      if (g.rs === OPEN && pf >= g.rH) {
        g.rs = REFUNDED;
        g.rX = 0;
        return "ROOT refunded";
      }
      return "ROOT refund refused";
    }
    if (f === "ecP") {
      if (g.es === OPEN && g.eE > 0) {
        g.es = CLAIMED;
        return "tokens claimed";
      }
      return "token claim reverted";
    }
    if (f === "erP") {
      if (g.es === OPEN && g.eE <= 0) {
        g.es = REFUNDED;
        return "tokens refunded";
      }
      return "token refund reverted";
    }
    throw new Error(f);
  }

  // ------------------------------------------------------------------ honest user

  const S2 = 1, S3 = 2;

  /** The first time the secret leaves the user's device: S2 on the true state. */
  function revealCheck(a) {
    if (a.uSO) return;
    let safe;
    if (sell) safe = a.es === OPEN && a.eE * c.Q >= c.timing.revealMarginSeconds;
    else safe = a.rs === OPEN && a.rC + a.lag <= 0 && a.rH * c.unitBlocks >= c.timing.finalityMarginBlocks;
    if (!safe) a.bad |= S2;
  }

  /** src/client/swap.mjs advanceSell, one call with act = { evm, iceSigner } (keySigner). */
  function userSell(s) {
    if (s.uT) return [["", s]];
    const out = [];
    // [mine, tip] from every relay, else (degraded) from any relay that answers.
    const reads = [];
    for (const o of agreed(s, RU, false)) {
      if (o.ok && !(c.patched && !o.lock && iceView(s))) reads.push({ mine: o.lock, cost: o.cost, tag: o.tag });
      else {
        for (const any of anyRead(s, RU)) {
          // no relay answers: statusAny throws, "Not acting yet"
          if (!any.lock) reads.push({ idle: true, cost: o.cost + any.cost, tag: `${o.tag}->any:${any.tag || "none"}` });
          else reads.push({ mine: any.lock, cost: o.cost + any.cost, tag: `${o.tag}->any:${any.tag}`, degraded: true });
        }
      }
    }
    for (const r of reads) {
      if (r.cost > s.out) continue;
      const a = clone(s);
      a.out -= r.cost;
      const mine = r.mine;
      const lab = (x) => `user: ${x}${r.tag ? ` [${r.tag}]` : ""}`;
      if (r.idle) {
        out.push([lab("not acting (no relay answers)"), a]);
        continue;
      }
      // Paid: the resolver's lock is claimed.
      if (a.es === CLAIMED) {
        a.uSO = 1;
        if (mine?.state === "claimed") {
          a.uT = 1;
          out.push([lab("completed"), a]);
          continue;
        }
        if (mine?.state === "open" && mine.expiryFinal) {
          out.push([lab("paid; refunds own ROOT too"), refundSell(a)]);
          continue;
        }
        out.push([lab("paid; waits"), a]);
        continue;
      }
      if (mine?.state === "refunded") {
        a.uT = 2;
        out.push([lab("refunded (terminal)"), a]);
        continue;
      }
      if (a.es === OPEN) {
        // A claim not yet in a block is resent every 120 s (same nonce, higher fee): the intent stays.
        if (a.ecP >= 0) {
          out.push([lab("claim pending"), a]);
          continue;
        }
        let ready;
        if (a.uSO) ready = a.eE * c.Q > 60;
        else ready = a.eI >= userConfT && a.eE * c.Q >= c.timing.revealMarginSeconds;
        if (ready) {
          revealCheck(a);
          a.uSO = 1;
          a.ecP = 0;
          if (advRes) a.asec = 1; // the claim's calldata is public in the mempool
          out.push([lab("claims the tokens (secret out)"), a]);
          continue;
        }
      }
      out.push([lab("refund step"), refundStepSell(a, mine)]);
    }
    return out;
  }
  function refundStepSell(a, mine) {
    if (mine?.state === "open" && mine.expiryFinal) return refundSell(a);
    // patch 02: every relay is asked whether one shows the expiry final (honest relays answering)
    if (c.patched && mine?.state === "open" && a.rs === OPEN && a.rH + a.lag <= 0) return refundSell(a);
    return a;
  }
  function refundSell(a) {
    if (a.irP < 0 && a.rs === OPEN) a.irP = 0; // sent (again) until the lock reads refunded
    return a;
  }

  /** src/client/swap.mjs advanceBuy, one call with act = { evm, iceSigner }. */
  function userBuy(s) {
    if (s.uT) return [["", s]];
    const out = [];
    // findResolverLock: LOCKED message or the incoming open locks, both checked through relay 0.
    const finds = [];
    if (s.uRL) finds.push({ found: 1, cost: 0, tag: "" });
    else if (s.rs === OPEN) {
      const relay0Adv = RU.adv > 0 && RU.advFirst;
      finds.push({ found: 1, cost: 0, tag: "" });
      if (relay0Adv) finds.push({ found: 0, cost: 0, tag: "relay 0 hides the lock" });
      else if (s.out > 0) finds.push({ found: 0, cost: 1, tag: "relay 0 out" });
    } else finds.push({ found: 0, cost: 0, tag: "" });
    for (const fd of finds) {
      const views = [];
      if (fd.found) {
        if (!s.uSO) {
          for (const o of agreed(s, RU, true)) views.push(o.ok ? { l: o.lock, hi: o.hi, fin: o.fin, cost: o.cost, tag: o.tag } : { l: null, why: true, cost: o.cost, tag: o.tag });
        } else {
          for (const any of anyRead(s, RU)) views.push({ l: any.lock, hi: 0, fin: -s.lag, cost: any.cost, tag: any.tag, tipAny: true });
        }
      } else views.push({ l: null, cost: 0, tag: "" });
      for (const v of views) {
        const cost = fd.cost + v.cost;
        if (cost > s.out) continue;
        const a = clone(s);
        a.out -= cost;
        if (fd.found) a.uRL = 1;
        const tag = [fd.tag, v.tag].filter(Boolean).join(",");
        const lab = (x) => `user: ${x}${tag ? ` [${tag}]` : ""}`;
        const l = v.l;
        if (l?.state === "claimed") {
          a.uSO = 1;
          // completed once the claim is in a final block (statusAny's finalized height after reveal)
          if (l.closedFinal) {
            a.uT = 1;
            out.push([lab("completed"), a]);
          } else out.push([lab("claimed, waiting for finality"), a]);
          continue;
        }
        if (l?.state === "open") {
          if (!a.uSO) {
            const finalOk = l.real ? l.created <= v.fin : l.final;
            const leftOk = l.real ? (l.H - v.hi - (c.patched ? c.staleMarginU : 0)) * c.unitBlocks >= c.timing.finalityMarginBlocks : true;
            if (finalOk && leftOk) {
              revealCheck(a);
              const sent = clone(a);
              sent.uSO = 1;
              if (sent.icP < 0) sent.icP = 0;
              if (advRes) sent.asec = 1; // submitted to the relays (and the pool): the secret is public
              out.push([lab(`claims the ROOT (secret out)${l.real ? "" : " on a forged lock"}`), sent]);
              if (c.crashPersist && a.dnU > 0 && !c.patched) {
                // iceClaim sets rec.secretOut only after iceSigner.claim returns; the page saves the
                // record after advance returns. Closed in between: the record says "private".
                const lost = clone(a);
                if (lost.icP < 0) lost.icP = 0;
                if (advRes) lost.asec = 1;
                lost.cr = 1;
                out.push([lab("claims the ROOT, page closes before the record is saved"), lost]);
              }
              continue;
            }
            // falls through to the refund branch
          } else if (!l.expiryFinal) {
            if (a.icP < 0) a.icP = 0; // resent every 30 s
            out.push([lab("resends the ROOT claim"), a]);
            continue;
          }
        }
        // Nothing to claim: the user's own token lock comes back after its expiry.
        if (a.es === REFUNDED) {
          a.uT = 2;
          out.push([lab("refunded"), a]);
          continue;
        }
        if (a.es === OPEN && a.eE <= 0) {
          if (a.erP < 0) a.erP = 0;
          out.push([lab("refunds the tokens"), a]);
          continue;
        }
        out.push([lab("waits"), a]);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ honest resolver

  /** src/resolver/bot.mjs handleSell (with the tick's done rule). */
  function resolverSell(s) {
    if (s.rD || !s.rK) return [["", s]];
    const out = [];
    if (s.rL === 0) {
      // Before locking: the user's lock and the tip, both agreed.
      for (const o of agreed(s, RR, true)) {
        if (o.cost > s.out) continue;
        const a = clone(s);
        a.out -= o.cost;
        const lab = (x) => `resolver: ${x}${o.tag ? ` [${o.tag}]` : ""}`;
        if (!o.ok) {
          out.push([lab("tick error (relays)"), a]);
          continue;
        }
        const l = o.lock;
        if (l && l.state !== "open") {
          a.rD = 1;
          out.push([lab(`user's lock is ${l.state}: done`), a]);
          continue;
        }
        if (!l) {
          out.push([lab("waits (lock not on chain)"), a]);
          continue;
        }
        const final = l.real ? l.created <= o.fin : l.final;
        const remaining = l.real ? (l.H - o.hi - (c.patched ? c.staleMarginU : 0)) * U8 : 1e9;
        if (!final) {
          out.push([lab("waits (not final)"), a]);
          continue;
        }
        if (remaining < c.sellNeedSec) {
          // a lock that can never pass is released after the quote window and the grace (600 s)
          if (a.t * c.Q > c.quoteTtl + c.timing.orderLockWindowSeconds + 600) a.rD = 3;
          out.push([lab("lock expires too soon: not funded"), a]);
          continue;
        }
        // funds: EVM lock with expiry = chain now + evmShort
        const S3ok = a.rs === OPEN && a.rC + a.lag <= 0 && a.rH * U8 >= c.sellNeedSec;
        if (!S3ok) a.bad |= S3;
        a.rL = 1;
        a.eE = c.evmShortT;
        a.es = PENDING;
        a.eP = 0;
        out.push([lab(`locks tokens, expiry now+${c.evmShortT}t${l.real ? "" : " against a forged lock"}`), a]);
      }
      return out;
    }
    if (s.es === PENDING || s.es === REJECTED) return [["", s]]; // lockIdOf waits for the receipt
    // myLock known.
    if (!s.rCl) {
      if (s.es === CLAIMED) {
        // the secret, from the escrow; then the user's lock from any relay that answers
        const opts = anyRead(s, RR);
        for (const any of opts) {
          if (any.cost > s.out) continue;
          const a = clone(s);
          a.out -= any.cost;
          a.rSec = 1;
          const lab = (x) => `resolver: ${x}${any.tag ? ` [${any.tag}]` : ""}`;
          const l = any.lock;
          if (!l) {
            out.push([lab("secret known; no relay shows the user's lock"), a]);
            continue;
          }
          if (l.state === "open") {
            a.rCl = 1;
            if (a.icP < 0) a.icP = 0;
            out.push([lab("claims the ROOT"), a]);
          } else if (c.patched) {
            // patch 01: give up only on what every relay shows closed in a final block; else claim
            const v = iceView(s);
            if (v && v.state !== "open" && v.closedFinal && RR.adv === 0) {
              a.rCl = 2;
              a.rD = 2;
              out.push([lab(`every relay shows the lock ${v.state} (final): done`), a]);
            } else {
              a.rCl = 1;
              if (a.icP < 0) a.icP = 0;
              out.push([lab("claims the ROOT anyway (only some relays answered)"), a]);
            }
          } else {
            a.rCl = 2;
            a.rD = 2;
            out.push([lab(`user's lock reads ${l.state}: claim recorded as "already ${l.state}", done`), a]);
          }
        }
        return out;
      }
      if (s.es === OPEN && s.eE <= 0) {
        const a = clone(s);
        if (a.erP < 0) a.erP = 0;
        return [["resolver: refunds its tokens", a]];
      }
      if (s.es === REFUNDED) {
        const a = clone(s);
        a.rD = 1;
        return [["resolver: refunded, done", a]];
      }
      return [["", s]];
    }
    if (s.rCl === 1 && !s.rCC) {
      // confirmed when every relay shows it claimed in a final block; else resend while any shows open
      const a = clone(s);
      if (a.rs === CLAIMED && a.rX + a.lag <= 0 && RR.adv === 0) {
        a.rCC = 1;
        a.rD = 1;
        return [["resolver: claim final, done", a]];
      }
      const outs = [];
      for (const any of anyRead(s, RR)) {
        if (any.cost > s.out) continue;
        const b = clone(a);
        b.out -= any.cost;
        if (any.lock?.state === "open" && b.icP < 0) b.icP = 0;
        outs.push([any.lock?.state === "open" ? `resolver: resends the ROOT claim${any.tag ? ` [${any.tag}]` : ""}` : "", b]);
      }
      return outs;
    }
    return [["", s]];
  }

  /** src/resolver/bot.mjs handleBuy (with the tick's done rule). */
  function resolverBuy(s) {
    if (s.rD || !s.rK) return [["", s]];
    const out = [];
    if (s.rL === 0) {
      if (s.es !== OPEN) {
        const a = clone(s);
        a.rD = 1;
        return [["resolver: user's lock closed: done", a]];
      }
      // iceStatus agreed, then the check of the token lock
      for (const o of agreed(s, RR, false)) {
        if (o.cost > s.out) continue;
        const a = clone(s);
        a.out -= o.cost;
        const lab = (x) => `resolver: ${x}${o.tag ? ` [${o.tag}]` : ""}`;
        if (!o.ok) {
          out.push([lab("tick error (relays)"), a]);
          continue;
        }
        const conf = a.eI >= resConfT;
        const left = a.eE * c.Q;
        if (!conf || left < c.buyNeedSec) {
          out.push([lab(conf ? "token lock expires too soon: waits" : "waits for confirmations"), a]);
          continue;
        }
        const lo = o.hi; // statusAgreed lowHeight (the model's stale tip is the low one)
        a.rH = lo + c.iceShortU;
        const S3ok = a.es === OPEN && a.eE * c.Q >= c.buyNeedSec && a.rH <= c.iceShortU;
        if (!S3ok) a.bad |= S3;
        a.rL = 1;
        a.rs = PENDING;
        a.rP = 0;
        out.push([lab(`locks ROOT, expiry tip${lo ? lo : ""}+${c.iceShortU}u`), a]);
      }
      return out;
    }
    if (s.rL === 1) {
      // onChain once the agreed read shows it (in any state); the bytes are resubmitted until then
      if (s.rs === OPEN || s.rs === CLAIMED || s.rs === REFUNDED) {
        const outs = [];
        if (c.patched) {
          // patch 01: any relay that shows our own lock is enough
          for (const any of anyRead(s, RR)) {
            if (any.cost > s.out) continue;
            const a = clone(s);
            a.out -= any.cost;
            if (any.lock) a.rL = 2;
            outs.push([any.lock ? "resolver: its ROOT lock is on chain" : "", a]);
          }
          return outs;
        }
        for (const o of agreed(s, RR, false)) {
          if (o.cost > s.out) continue;
          const a = clone(s);
          a.out -= o.cost;
          if (o.ok) a.rL = 2;
          outs.push([o.ok ? "resolver: its ROOT lock is on chain" : "", a]);
        }
        return outs;
      }
      return [["", s]];
    }
    if (!s.rCl) {
      // every relay's view; any one showing it claimed with a secret that opens the lock is enough
      const outs = [];
      for (const any of anyRead(s, RR)) {
        if (any.cost > s.out) continue;
        const a = clone(s);
        a.out -= any.cost;
        const tag = any.tag ? ` [${any.tag}]` : "";
        const honestSeen = any.cost === 0; // honest relays answered
        const secretSeen = (honestSeen && s.rs === CLAIMED) || a.rSec;
        if (secretSeen) {
          a.rSec = 1;
          if (a.es === OPEN) {
            if (a.ecP < 0) a.ecP = 0;
            outs.push([`resolver: claims the tokens${tag}`, a]);
          } else if (a.ecP < 0) {
            a.rCl = 2;
            a.rD = 2;
            outs.push([`resolver: the user's token lock is ${["", "", "open", "claimed", "refunded"][a.es]}: "already", done`, a]);
          } else outs.push(["", a]);
          continue;
        }
        const l = any.lock;
        const dueSomewhere = c.patched && honestSeen && s.rs === OPEN && s.rH + s.lag <= 0;
        if ((l?.state === "open" && l.expiryFinal) || dueSomewhere) {
          if (a.irP < 0) a.irP = 0;
          outs.push([`resolver: refunds its ROOT${tag}`, a]);
        } else if (l?.state === "refunded" && c.patched) {
          const v = iceView(s);
          if (v?.state === "refunded" && v.closedFinal && RR.adv === 0) {
            a.rRC = 1;
            a.rD = 1;
            outs.push([`resolver: refunded on every relay, done${tag}`, a]);
          } else outs.push(["", a]);
        } else if (l?.state === "refunded") {
          a.rRC = 1;
          a.rD = 1;
          outs.push([`resolver: refunded, done${tag}`, a]);
        } else outs.push(["", a]);
      }
      return outs;
    }
    return [["", s]];
  }

  // ------------------------------------------------------------------ adversary

  function adversary(s) {
    const out = [["", s]];
    if (advUser) {
      if (sell) {
        // claim the resolver's token lock (reveals the secret) / refund its own ROOT
        if (s.es === OPEN && s.eE > 0) {
          const a = clone(s);
          a.es = CLAIMED;
          out.push(["adversary: claims the tokens", a]);
        }
        if (s.rs === OPEN && s.rH + s.lag <= 0) {
          const a = clone(s);
          a.rs = REFUNDED;
          a.rX = 0;
          out.push(["adversary: refunds its ROOT", a]);
        }
      } else {
        if (s.rs === OPEN && -s.lag < s.rH) {
          const a = clone(s);
          a.rs = CLAIMED;
          a.rX = 0;
          out.push(["adversary: claims the ROOT (secret on IceRoot)", a]);
        }
        if (s.es === OPEN && s.eE <= 0) {
          const a = clone(s);
          a.es = REFUNDED;
          out.push(["adversary: refunds its tokens", a]);
        }
      }
    }
    if (advRes) {
      if (sell) {
        if (s.es === NONE) {
          for (let x = c.escrowMinT; x <= c.evmShortT + 2; x += c.advGridStep) {
            const a = clone(s);
            a.es = OPEN;
            a.eE = x;
            a.eI = 0;
            out.push([`adversary: locks tokens, expiry now+${x}t`, a]);
          }
        }
        if (s.rs === OPEN && s.asec && -s.lag < s.rH) {
          const a = clone(s);
          a.rs = CLAIMED;
          a.rX = 0;
          out.push(["adversary: claims the ROOT with the secret", a]);
        }
        if (s.es === OPEN && s.eE <= 0) {
          const a = clone(s);
          a.es = REFUNDED;
          out.push(["adversary: refunds its tokens", a]);
        }
      } else {
        if (s.rs === NONE) {
          for (let x = c.minLockU; x <= c.iceShortU + 6; x += c.advGridStep) {
            const a = clone(s);
            a.rs = OPEN;
            a.rH = x;
            a.rC = 0;
            out.push([`adversary: locks ROOT, expiry tip+${x}u`, a]);
          }
        }
        if (s.es === OPEN && s.asec && s.eE > 0) {
          const a = clone(s);
          a.es = CLAIMED;
          out.push(["adversary: claims the tokens with the secret", a]);
        }
        if (s.rs === OPEN && s.rH + s.lag <= 0) {
          const a = clone(s);
          a.rs = REFUNDED;
          a.rX = 0;
          out.push(["adversary: refunds its ROOT", a]);
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ one tick

  function partySteps(s, who) {
    const down = who === "user" ? "dnU" : "dnR";
    const honest = who === "user" ? honestUser : honestRes;
    if (!honest) return [["", s]];
    const out = [];
    if (s.cr && who === "user") {
      // the page was closed: it stays closed at least this tick
      const a = clone(s);
      a.dnU -= 1;
      a.cr = 0;
      return [["user: page closed", a]];
    }
    if (s[down] > 0) {
      const a = clone(s);
      a[down] -= 1;
      out.push([`${who}: offline`, a]);
    }
    const step = who === "user" ? (sell ? userSell : userBuy) : (sell ? resolverSell : resolverBuy);
    out.push(...step(s));
    return out;
  }

  function next(s) {
    if (verdict(s).final) return [];
    const res = [];
    for (const [l1, a] of envSteps(s)) {
      for (const [l2, b] of partySteps(a, "user")) {
        for (const [l3, c3] of partySteps(b, "resolver")) {
          for (const [l4, d] of adversary(c3)) {
            res.push([[l1, l2, l3, l4].filter(Boolean).join(" | "), d]);
          }
        }
      }
    }
    return res;
  }

  // ------------------------------------------------------------------ properties

  const closed = (x) => x === NONE || x === CLAIMED || x === REFUNDED || x === REJECTED;
  /**
   * { final, violation }: S2/S3 as soon as they happen; S1 and L1 once nothing can change
   * (every lock closed and nothing pending) or at the horizon (a lock still open there is stuck:
   * every expiry, stall, delay and resend period is behind it).
   */
  function verdict(s) {
    if (s.bad & S2) return { final: true, violation: "S2" };
    if (s.bad & S3) return { final: true, violation: "S3" };
    const pending = PEND.some(([f]) => s[f] >= 0) || s.es === PENDING || s.rs === PENDING;
    const quiet = closed(s.rs) && closed(s.es) && !pending;
    const atEnd = quiet || s.t >= c.horizonT;
    if (!atEnd) {
      // a loss is final as soon as it happens (the other lock can no longer pay the honest party)
      const v = lossNow(s);
      return v ? { final: true, violation: v } : { final: false };
    }
    const v = lossNow(s) ?? stuck(s);
    return { final: true, violation: v };
  }
  function lossNow(s) {
    if (!advUser && !advRes) {
      // both honest: any one-sided outcome is an L1 violation (and a loss for one of them)
      if ((s.rs === CLAIMED && s.es === REFUNDED) || (s.es === CLAIMED && s.rs === REFUNDED)) return "L1-mixed";
      return null;
    }
    if (sell) {
      if (honestUser && s.rs === CLAIMED && (s.es === REFUNDED || s.es === REJECTED || s.es === NONE) && closed(s.es)) return "S1-user";
      if (honestRes && s.es === CLAIMED && (s.rs === REFUNDED)) return "S1-resolver";
    } else {
      if (honestUser && s.es === CLAIMED && s.rs === REFUNDED) return "S1-user";
      if (honestRes && s.rs === CLAIMED && s.es === REFUNDED) return "S1-resolver";
    }
    if (!advUser && !advRes) {
      if ((s.rs === CLAIMED && s.es === REFUNDED) || (s.es === CLAIMED && s.rs === REFUNDED)) return "L1-mixed";
    }
    return null;
  }
  function stuck(s) {
    if (!advUser && !advRes) {
      if (s.rs === OPEN || s.es === OPEN) return "L1-stuck";
      if ((s.rs === CLAIMED) !== (s.es === CLAIMED)) return "L1-mixed";
      return null;
    }
    // the honest owner of a lock still open at the horizon never took it back
    const userOwnsRoot = sell;
    if (s.rs === OPEN) {
      const ownerHonest = userOwnsRoot ? honestUser : honestRes;
      const paid = userOwnsRoot ? s.es === CLAIMED : false;
      if (ownerHonest && !paid) return userOwnsRoot ? "S1-user-stuck" : "S1-resolver-stuck";
      if (!advUser && !advRes) return "L1-stuck";
    }
    if (s.es === OPEN) {
      const ownerHonest = sell ? honestRes : honestUser;
      const paid = sell ? false : s.rs === CLAIMED;
      if (ownerHonest && !paid) return sell ? "S1-resolver-stuck" : "S1-user-stuck";
      if (!advUser && !advRes) return "L1-stuck";
    }
    // honest party that lost with the other side still open at the horizon
    if (sell && honestUser && s.rs === CLAIMED && s.es !== CLAIMED) return "S1-user";
    if (sell && honestRes && s.es === CLAIMED && s.rs !== CLAIMED) return "S1-resolver";
    if (!sell && honestUser && s.es === CLAIMED && s.rs !== CLAIMED) return "S1-user";
    if (!sell && honestRes && s.rs === CLAIMED && s.es !== CLAIMED) return "S1-resolver";
    if (!advUser && !advRes && !((s.rs === CLAIMED && s.es === CLAIMED) || (!(s.rs === CLAIMED) && !(s.es === CLAIMED)))) return "L1-mixed";
    return null;
  }

  return { init, next, verdict, key, cfg: c };
}

/** A short human description of a state, for traces. */
export function show(s, c) {
  const L = LOCK_STATE;
  const ice = s.rs ? `ROOT ${L[s.rs]} expiry tip${s.rH >= 0 ? "+" : ""}${s.rH}u fin=tip-${s.lag}u` : "ROOT none";
  const evm = s.es ? `tokens ${L[s.es]} expiry now${s.eE >= 0 ? "+" : ""}${s.eE}t` : "tokens none";
  const pend = ["rP", "icP", "irP", "eP", "ecP", "erP"].filter((f) => s[f] >= 0).map((f) => `${f}:${s[f]}`).join(" ");
  return `t=${s.t} (${((s.t * c.Q) / 3600).toFixed(2)} h) ${ice}; ${evm}${pend ? `; pending ${pend}` : ""}; user{secretOut:${s.uSO} term:${s.uT}} resolver{done:${s.rD} lock:${s.rL} claim:${s.rCl}} budgets{stall:${s.stl} finStall:${s.fsl} out:${s.out} iceCens:${s.icb} evmCens:${s.ecb}}`;
}
