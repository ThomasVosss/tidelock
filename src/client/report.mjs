// Optional documents, made on the user's request and only on the user's device: a receipt for one
// swap, and a provenance report for an IceRoot address. Both read public chain data only, send
// nothing anywhere, and are rendered as a self-contained HTML page the user can print or save as
// PDF, plus a JSON file with the same facts for an accountant or a bank.
//
// A receipt shows both locks of the swap and the one fact that ties them together: the same SHA-256
// hash lock, opened by the same secret. Anyone can check it on the two public chains.
import { sha256, verifyMessage } from "viem";
import { ESCROW_ABI, readEvmLock } from "../evm.mjs";
import { formatUnits, orderOf, quoteMessage, sameEvm, strip0x, with0x } from "../protocol.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const iso = (sec) => (sec ? new Date(sec * 1000).toISOString().replace(".000Z", "Z") : "");

async function evmEvent(pub, escrow, name, lockId, fromBlock) {
  const logs = await pub.getContractEvents({ address: escrow, abi: ESCROW_ABI, eventName: name, args: { lockId: with0x(lockId) }, fromBlock: BigInt(fromBlock ?? 0) });
  const l = logs[0];
  if (!l) return null;
  const block = await pub.getBlock({ blockNumber: l.blockNumber });
  return { tx: l.transactionHash, block: Number(l.blockNumber), time: Number(block.timestamp), args: l.args };
}

/**
 * Gathers the facts of one swap from both chains. `m` is the market (createMarket), `rec` the swap
 * record, `token` = { symbol, decimals }, `links` = { evmTx, evmAddress, iceTx, iceAddress } URL
 * templates with {id}.
 */
export async function buildReceipt(m, rec, { token, links = {}, network = {} }) {
  const o = orderOf(rec.request, rec.quote);
  const evmLockId = rec.side === "sell" ? rec.resolverLock : rec.userLock;
  const iceLockId = rec.side === "sell" ? rec.userLock : rec.resolverLock;
  let [evmLock, iceLock, locked, claimed, refunded] = await Promise.all([
    evmLockId ? readEvmLock(m.evmPub, m.market.escrow, with0x(evmLockId)) : null,
    // Every relay's agreed view (m.iceLock), as for any decision; one relay's answer is not a record.
    iceLockId ? (m.iceLock ? m.iceLock(iceLockId) : m.ice.lock(iceLockId)).catch(() => null) : null,
    evmLockId ? evmEvent(m.evmPub, m.market.escrow, "Locked", evmLockId, m.fromBlock) : null,
    evmLockId ? evmEvent(m.evmPub, m.market.escrow, "Claimed", evmLockId, m.fromBlock) : null,
    evmLockId ? evmEvent(m.evmPub, m.market.escrow, "Refunded", evmLockId, m.fromBlock) : null,
  ]);
  // The IceRoot lock must be this swap's: between the two parties, the order's amount, its hash lock.
  const [iceFrom, iceTo] = rec.side === "sell" ? [o.userIce, o.resolverIce] : [o.resolverIce, o.userIce];
  // The record is only this device's notes (its holder can edit them): every figure the receipt
  // states must be read back from a lock on chain that carries it. A lock that does not carry the
  // order's terms is not a leg of this swap and is left out, and the receipt says what is missing.
  const problems = [];
  const hashLock = strip0x(String(o.hashLock));
  if (iceLock && (iceLock.sender !== iceFrom || iceLock.recipient !== iceTo || BigInt(iceLock.amount) !== BigInt(o.rootAmount) || strip0x(String(iceLock.hashLock)) !== hashLock || !["open", "claimed", "refunded"].includes(iceLock.state))) {
    iceLock = null;
    problems.push("the IceRoot lock named by this swap does not carry its terms");
  }
  // The Ethereum lock likewise: from the payer to the payee of the order, its token and amount, its
  // hash lock, on this page's escrow (never the escrow the record names).
  const [evmFrom, evmTo] = rec.side === "sell" ? [o.resolverEvm, o.userEvm] : [o.userEvm, o.resolverEvm];
  if (evmLock && (!sameEvm(evmLock.sender, evmFrom) || !sameEvm(evmLock.recipient, evmTo) || !sameEvm(evmLock.token, o.token) || BigInt(evmLock.amount) !== BigInt(o.tokenAmount) || strip0x(String(evmLock.hashLock)) !== hashLock)) {
    evmLock = null;
    locked = claimed = refunded = null;
    problems.push("the Ethereum lock named by this swap does not carry its terms");
  }
  if (!sameEvm(o.escrow, m.market.escrow)) problems.push("the swap names another escrow contract than this page's");
  if (sameEvm(o.userEvm, o.resolverEvm) || o.userIce === o.resolverIce) problems.push("both sides of the swap are the same address");
  if (iceLockId && !iceLock && !problems.some((x) => x.startsWith("the IceRoot"))) problems.push("the IceRoot lock was not found");
  if (evmLockId && !evmLock && !problems.some((x) => x.startsWith("the Ethereum"))) problems.push("the Ethereum lock was not found");
  // The secret shown is the one that opens the hash lock, or none.
  const opens = (x) => typeof x === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(x) && strip0x(sha256(with0x(x))) === hashLock;
  const evmState = ["none", "open", "claimed", "refunded"][evmLock?.state ?? 0];
  // The counterparty's signature over every term of the order: without it the record's quote is only
  // this device's notes (two addresses of one holder can make both locks at any price).
  const q = rec.quote ?? {};
  const signedTerms = { ...o, requestId: rec.request?.id, validUntil: q.validUntil };
  const sigOk = typeof q.sig === "string" && (await verifyMessage({ address: o.resolverEvm, message: quoteMessage(signedTerms), signature: q.sig }).catch(() => false));
  if (!sigOk) problems.push("the quote does not carry a valid signature of the counterparty named in it");
  // One leg claimed and the other refunded is not "nothing was exchanged": the record does not say
  // one exchange, and neither does the receipt.
  const claimedLeg = evmState === "claimed" || iceLock?.state === "claimed";
  const refundedLeg = evmState === "refunded" || iceLock?.state === "refunded";
  if (claimedLeg && refundedLeg) problems.push("one leg was claimed and the other refunded: the two legs did not settle as one exchange");
  const consistent = !problems.some((x) => /another escrow|same address|valid signature|did not settle/.test(x));
  const outcome = !consistent ? "not verified" : evmState === "claimed" && iceLock?.state === "claimed" ? "completed" : refundedLeg ? "refunded" : "in progress";
  const revealed = [claimed?.args?.secret ? strip0x(claimed.args.secret) : null, iceLock?.secret ?? null].find(opens) ?? null;
  const fill = (tpl, id) => (tpl ? tpl.replace("{id}", id) : null);
  return {
    kind: "swap receipt",
    generatedAt: new Date().toISOString(),
    software: "Tidelock (open source)",
    outcome,
    side: rec.side === "sell" ? "sold ROOT" : "bought ROOT",
    swapId: rec.id,
    hashLock: o.hashLock,
    secret: outcome === "completed" ? revealed : null,
    problems,
    networks: { iceroot: network.iceName ?? "IceRoot", evm: network.evmName ?? `EVM chain ${o.evmChainId}`, evmChainId: o.evmChainId, escrow: m.market.escrow },
    amounts: {
      root: formatUnits(o.rootAmount, 18), rootUnits: o.rootAmount,
      token: formatUnits(o.tokenAmount, token.decimals), tokenUnits: o.tokenAmount, tokenSymbol: token.symbol, tokenAddress: o.token,
      pricePerRoot: formatUnits((BigInt(o.tokenAmount) * 10n ** 18n) / BigInt(o.rootAmount), token.decimals),
    },
    you: { iceroot: o.userIce, evm: o.userEvm },
    counterparty: { iceroot: o.resolverIce, evm: o.resolverEvm, role: "resolver" },
    iceLeg: iceLock && {
      lockId: iceLockId, link: fill(links.iceTx, iceLockId), from: iceLock.sender, to: iceLock.recipient, amount: formatUnits(iceLock.amount, 18),
      hashLock: iceLock.hashLock, state: iceLock.state, lockedAtHeight: iceLock.createdHeight, closedAtHeight: iceLock.closedHeight, expiryHeight: iceLock.expiryHeight,
    },
    evmLeg: evmLock && {
      lockId: strip0x(evmLockId), from: evmLock.sender, to: evmLock.recipient, amount: formatUnits(evmLock.amount, token.decimals), tokenSymbol: token.symbol,
      hashLock: strip0x(evmLock.hashLock), state: evmState,
      lockTx: locked?.tx ?? null, lockTxLink: locked ? fill(links.evmTx, locked.tx) : null, lockedAt: iso(locked?.time),
      closeTx: (claimed ?? refunded)?.tx ?? null, closeTxLink: claimed ?? refunded ? fill(links.evmTx, (claimed ?? refunded).tx) : null, closedAt: iso((claimed ?? refunded)?.time),
    },
    counterpartyChecks: rec.quote.risk
      ? { result: rec.quote.risk.ok ? "passed" : "refused", sources: rec.quote.risk.checked, incomplete: rec.quote.risk.incomplete ?? null, at: rec.quote.risk.at ?? null }
      : null,
    quote: { signedBy: o.resolverEvm, validUntil: iso(rec.quote.validUntil), takenAt: iso(rec.lockedAt) },
    proof: "Both locks carry the same SHA-256 hash lock. The claim of one revealed the secret that opened the other: the two transfers are one atomic exchange. Check both on the public explorers.",
    verify: [
      "This receipt is made by the account holder's own device and proves nothing by itself: only the two on-chain records below do.",
      `On ${network.evmName ?? "Ethereum"}, the lock must be in the smart contract ${m.market.escrow}, and that must be the published Tidelock escrow for this network: a receipt that points to another contract proves nothing.`,
      "The Ethereum lock's sender, recipient, token, amount and hash lock, and the IceRoot lock's sender, recipient, amount and hash lock, must equal the figures of this receipt.",
      "Both hash locks must be the same, and the SHA-256 of the revealed secret must equal it. The two sides must be different addresses.",
    ],
    valuation: "Not included: add the value in your currency at the time of the swap from a price source of your choice.",
  };
}

/**
 * The provenance report of an IceRoot address: every credit the indexer knows (genesis allocation,
 * transfers, validator rewards and donations, hash-lock claims, swaps), with totals per kind, and
 * the swaps of this device that moved ROOT out to an EVM chain.
 */
export async function buildProvenance({ indexer, address, swaps = [], from = null, to = null, links = {} }) {
  const raw = await indexer.received(address, { kinds: ["issue", "transfer", "reward", "donation", "time_lock_claim", "htlc_claim", "htlc_refund", "swap", "asset_create"] });
  // A row the report cannot state as a fact (no valid time or amount) is left out and counted, never
  // fatal: and the report says so, as it says when the indexer's list was cut.
  const wellFormed = (r) => r && typeof r === "object" && Number.isFinite(r.timestamp) && !Number.isNaN(new Date(r.timestamp).getTime()) && typeof r.kind === "string" && /^[0-9]{1,78}$/.test(String(r.amount?.value ?? ""));
  const rows = raw.filter(wellFormed);
  const incomplete = [];
  if (raw.truncated) incomplete.push(`the indexer returned only the newest ${raw.length} credits of this address: older credits are not in this report, and the totals count only those listed`);
  if (rows.length < raw.length) incomplete.push(`${raw.length - rows.length} credit${raw.length - rows.length === 1 ? "" : "s"} the indexer returned could not be read and ${raw.length - rows.length === 1 ? "is" : "are"} left out`);
  const within = rows.filter((r) => (!from || r.timestamp >= from) && (!to || r.timestamp <= to)).filter((r) => (r.amount?.currency?.metadata?.asset_id ?? "0".repeat(64)) === "0".repeat(64));
  const totals = {};
  for (const r of within) totals[r.kind] = (totals[r.kind] ?? 0n) + BigInt(r.amount.value);
  const fill = (tpl, id) => (tpl ? tpl.replace("{id}", id) : null);
  return {
    kind: "provenance report",
    generatedAt: new Date().toISOString(),
    software: "Tidelock (open source)",
    address,
    period: { from: from ? new Date(from).toISOString() : null, to: to ? new Date(to).toISOString() : null },
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, formatUnits(v, 18)])),
    credits: within.map((r) => ({
      time: new Date(r.timestamp).toISOString(), height: r.block_identifier?.index, kind: r.kind, amount: formatUnits(r.amount.value, 18),
      from: r.sender ?? null, tx: r.transaction_identifier?.hash ?? null, link: r.transaction_identifier?.hash ? fill(links.iceTx, r.transaction_identifier.hash) : null,
    })),
    // Where the ROOT went: each swap of this device from this address, to the EVM address it paid.
    swaps: swaps.filter((s) => s.quote && s.request.userIce === address).map((s) => ({
      id: s.id, side: s.side, state: s.state, root: formatUnits(s.request.rootAmount, 18),
      token: s.tokenInfo ? `${formatUnits(s.quote.tokenAmount, s.tokenInfo.decimals)} ${s.tokenInfo.symbol}` : s.quote.tokenAmount,
      evmAddress: s.request.userEvm, userLock: s.userLock, resolverLock: s.resolverLock, claimTx: s.claimTx ?? null,
    })),
    incomplete,
    note: "Kinds: issue = genesis allocation; reward and donation = validator income; transfer = received from another account; htlc_claim = received through a hash lock (a swap); htlc_refund = a lock that came back.",
    verify: "This report is made on the address holder's own device from one public indexer, and proves nothing by itself. Each credit can be checked by its transaction id and block height on any IceRoot explorer or node. The list of swaps made from this device comes from this device's own records, not from a chain.",
  };
}

const KIND_LABEL = { issue: "Genesis allocation", transfer: "Transfer received", reward: "Validator reward", donation: "Protocol donation", time_lock_claim: "Time lock claimed", htlc_claim: "Hash lock claimed (swap)", htlc_refund: "Hash lock refunded", swap: "Native swap", asset_create: "Asset created" };

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body{font:13px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif;color:#111;margin:32px auto;max-width:780px;padding:0 20px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:24px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}
table{width:100%;border-collapse:collapse}td,th{text-align:left;vertical-align:top;padding:5px 6px;border-bottom:1px solid #eee}
th{width:180px;color:#555;font-weight:500}.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all}
.note{color:#555;font-size:12px}.ok{color:#0a7a45;font-weight:600}a{color:#1a5fb4}
@media print{body{margin:0}a{color:#111;text-decoration:none}}
</style></head><body>${inner}</body></html>`;
}

const row = (k, v, mono = false) => `<tr><th>${esc(k)}</th><td${mono ? ' class="mono"' : ""}>${v}</td></tr>`;
const link = (text, href) => (href ? `<a href="${esc(href)}">${esc(text)}</a>` : esc(text));

export function receiptHtml(r) {
  const ice = r.iceLeg, evm = r.evmLeg;
  return page(`Swap receipt ${r.swapId.slice(0, 12)}`, `
<h1>Swap receipt</h1>
<div class="note">Generated ${esc(r.generatedAt)} by ${esc(r.software)} from public chain data.</div>
<h2>Summary</h2><table>
${row("Outcome", `<span class="${r.outcome === "completed" ? "ok" : ""}">${esc(r.outcome)}</span>`)}
${row("Operation", esc(r.side))}
${row("ROOT", `${esc(r.amounts.root)} ROOT`)}
${row(r.amounts.tokenSymbol, `${esc(r.amounts.token)} ${esc(r.amounts.tokenSymbol)}`)}
${row("Price", `${esc(r.amounts.pricePerRoot)} ${esc(r.amounts.tokenSymbol)} per ROOT`)}
${row("Your IceRoot address", esc(r.you.iceroot), true)}
${row("Your EVM address", esc(r.you.evm), true)}
${row("Counterparty (resolver)", `${esc(r.counterparty.evm)}<br>${esc(r.counterparty.iceroot)}`, true)}
${row("Networks", `${esc(r.networks.iceroot)} · ${esc(r.networks.evm)} (chain ${esc(r.networks.evmChainId)})`)}
${row("Escrow contract", esc(r.networks.escrow), true)}
</table>
<h2>IceRoot leg</h2><table>
${ice ? [row("Lock (transaction id)", link(ice.lockId, ice.link), true), row("From", esc(ice.from), true), row("To", esc(ice.to), true), row("Amount", `${esc(ice.amount)} ROOT`), row("State", esc(ice.state)), row("Locked at height", esc(ice.lockedAtHeight)), row("Closed at height", esc(ice.closedAtHeight ?? "")), row("Hash lock", esc(ice.hashLock), true)].join("") : row("Lock", "not found")}
</table>
<h2>EVM leg</h2><table>
${evm ? [row("Lock id", esc(evm.lockId), true), row("Lock transaction", link(evm.lockTx ?? "", evm.lockTxLink), true), row("Locked at", esc(evm.lockedAt)), row("From", esc(evm.from), true), row("To", esc(evm.to), true), row("Amount", `${esc(evm.amount)} ${esc(evm.tokenSymbol)}`), row("State", esc(evm.state)), row(evm.state === "refunded" ? "Refund transaction" : "Claim transaction", link(evm.closeTx ?? "", evm.closeTxLink), true), row("Closed at", esc(evm.closedAt)), row("Hash lock", esc(evm.hashLock), true)].join("") : row("Lock", "not found")}
</table>
<h2>Counterparty and quote</h2><table>
${row("Quote signed by", esc(r.quote?.signedBy), true)}
${row("Quote valid until", esc(r.quote?.validUntil))}
${row("First lock made", esc(r.quote?.takenAt))}
${r.counterpartyChecks ? row("Counterparty checks", `${esc(r.counterpartyChecks.result)} (${esc(r.counterpartyChecks.sources.join(", "))})${r.counterpartyChecks.incomplete ? `, incomplete: ${esc(r.counterpartyChecks.incomplete)}` : ""} at ${esc(r.counterpartyChecks.at ?? "")}`) : row("Counterparty checks", "not run")}
${row("Escrow screening", "every lock of this escrow is refused for addresses on its sanctions oracle, when it has one")}
</table>
<h2>Why the two legs are one exchange</h2>
<p>${esc(r.proof)}</p><table>
${row("Hash lock (SHA-256)", esc(r.hashLock), true)}
${r.secret ? row("Secret (revealed by the claim)", esc(r.secret), true) : ""}
</table>
<p class="note">${esc(r.valuation)}</p>`);
}

export function provenanceHtml(p) {
  const totals = Object.entries(p.totals).map(([k, v]) => row(KIND_LABEL[k] ?? k, `${esc(v)} ROOT`)).join("");
  const credits = p.credits.map((c) => `<tr><td>${esc(c.time.slice(0, 19).replace("T", " "))}</td><td>${esc(KIND_LABEL[c.kind] ?? c.kind)}</td><td>${esc(c.amount)}</td><td class="mono">${esc(c.from ?? "")}</td><td class="mono">${link(c.tx ? `${c.tx.slice(0, 16)}…` : "", c.link)}</td></tr>`).join("");
  const swaps = p.swaps.map((s) => `<tr><td class="mono">${esc(s.id.slice(0, 16))}…</td><td>${esc(s.side)}</td><td>${esc(s.root)} ROOT ⇄ ${esc(s.token)}</td><td>${esc(s.state)}</td><td class="mono">${esc(s.evmAddress)}<br>${esc(s.claimTx ?? s.userLock ?? "")}</td></tr>`).join("");
  return page(`Provenance ${p.address.slice(0, 16)}`, `
<h1>Provenance of ROOT</h1>
<div class="note">Generated ${esc(p.generatedAt)} by ${esc(p.software)} from the IceRoot indexer's public data.</div>
${p.incomplete?.length ? `<p class="note"><strong>Incomplete:</strong> ${p.incomplete.map(esc).join("; ")}.</p>` : ""}
<h2>Address</h2><table>${row("IceRoot address", esc(p.address), true)}${row("Period", `${esc(p.period.from ?? "start")} to ${esc(p.period.to ?? "now")}`)}</table>
<h2>Totals received, by origin</h2><table>${totals || row("Credits", "none in this period")}</table>
<h2>Every credit</h2>
<table><tr><th>Time (UTC)</th><th>Origin</th><th>ROOT</th><th>From</th><th>Transaction</th></tr>${credits}</table>
${swaps ? `<h2>Swaps made from this device</h2><table><tr><th>Swap</th><th>Side</th><th>Amount</th><th>State</th><th>EVM address and claim</th></tr>${swaps}</table>` : ""}
<p class="note">${esc(p.note)}</p>
${p.verify ? `<p class="note">${esc(p.verify)}</p>` : ""}`);
}

// ---- Printable receipt (PDF) ---------------------------------------------------------------
// The same facts as the HTML receipt, laid out for a reader who has never used a blockchain: a
// bank, an accountant, a tax office. Plain words first, then the figures, then how to check them,
// and the technical details last.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function humanDate(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}
function humanDuration(fromIso, toIso) {
  const ms = new Date(toIso) - new Date(fromIso);
  if (!(ms > 0)) return "";
  const min = Math.round(ms / 60000);
  return min < 1 ? "under a minute" : min < 90 ? `about ${min} minutes` : `about ${Math.round(min / 60)} hours`;
}

const INK = "#111111", DIM = "#5b6470", RULE = "#d9dde3", SOFT = "#f3f5f8", GOOD = "#0a7a45", WARN = "#a15c00", LINK = "#1a5fb4";

const SOURCE_LABEL = { lists: "public lists of sanctioned and mixer addresses", oracle: "the on-chain sanctions oracle", escrow: "the on-chain sanctions oracle", explorer: "the counterparty's transaction history", chainalysis: "the Chainalysis sanctions screening service" };

export async function receiptPdf(r) {
  const { PdfDoc, textWidth } = await import("./pdf.mjs");
  const doc = new PdfDoc({ title: `Swap receipt ${String(r.swapId ?? "").slice(0, 12)}` });
  const L = doc.margin, Wd = doc.width - 2 * doc.margin;
  const ice = r.iceLeg, evm = r.evmLeg, a = r.amounts, sym = a.tokenSymbol;
  const sold = r.side === "sold ROOT";
  const done = r.outcome === "completed", back = r.outcome === "refunded";
  const when = evm?.closedAt || r.quote?.takenAt || r.generatedAt;

  const heading = (s) => {
    doc.need(60).gap(26);
    doc.text(L, doc.y, s, { font: "bold", size: 12.5 });
    doc.gap(7).line(L, doc.y, L + Wd, doc.y, { color: RULE }).gap(4);
  };
  const table = (rows, { label = 140 } = {}) => {
    for (const [k, v, opt = {}] of rows) {
      if (v == null || v === "") continue;
      const font = opt.mono ? "mono" : opt.bold ? "bold" : "regular";
      const size = opt.mono ? 8.2 : 10;
      const { wrap } = doc.constructor.helpers;
      const lines = wrap(String(v), font, size, Wd - label - 8);
      const h = Math.max(lines.length * size * 1.45, 12) + 8;
      doc.need(h);
      const top = doc.y;
      doc.text(L, top - 14, k, { size: 9.5, color: DIM });
      lines.forEach((ln, i) => {
        const y = top - 14 - i * size * 1.45;
        doc.text(L + label, y, ln, { font, size, color: opt.color ?? (opt.uri ? LINK : INK) });
        if (opt.uri) doc.link(L + label, y - 3, textWidth(ln, font, size), size * 1.4, opt.uri);
      });
      doc.y = top - h;
      doc.line(L, doc.y + 2, L + Wd, doc.y + 2, { color: "#eceff3" });
    }
  };

  // Title band
  doc.rect(0, doc.height - 118, doc.width, 118, { fill: SOFT });
  doc.text(L, doc.height - 62, "Swap receipt", { font: "bold", size: 22 });
  doc.text(L, doc.height - 84, sold ? `Sale of ${a.root} ROOT for ${a.token} ${sym}` : `Purchase of ${a.root} ROOT for ${a.token} ${sym}`, { size: 12, color: DIM });
  const badge = done ? "COMPLETED" : back ? "REFUNDED" : r.outcome === "not verified" ? "NOT VERIFIED" : "IN PROGRESS";
  const bw = textWidth(badge, "bold", 9.5) + 20;
  doc.rect(L + Wd - bw, doc.height - 70, bw, 22, { fill: done ? GOOD : back ? WARN : DIM });
  doc.text(L + Wd - bw + 10, doc.height - 62.5, badge, { font: "bold", size: 9.5, color: "#ffffff" });
  doc.text(L, doc.height - 104, `Date of the exchange: ${humanDate(when)}`, { size: 9.5, color: DIM });
  doc.y = doc.height - 130;

  // In plain words
  heading("In plain words");
  const giveSide = sold ? `${a.root} ROOT on the ${r.networks.iceroot} network` : `${a.token} ${sym} on ${r.networks.evm}`;
  const getSide = sold ? `${a.token} ${sym} on ${r.networks.evm}` : `${a.root} ROOT on the ${r.networks.iceroot} network`;
  doc.para(done
    ? `On ${humanDate(when)}, the holder of the addresses listed in this receipt exchanged ${giveSide} for ${getSide}, at a price of ${a.pricePerRoot} ${sym} per ROOT.`
    : back
      ? `An exchange of ${giveSide} for ${getSide} was started but did not complete. The funds that had been locked went back to their owner; nothing was exchanged.`
      : r.outcome === "not verified"
        ? `This swap could not be confirmed on chain: ${(r.problems ?? []).join("; ")}. Do not rely on the figures below.`
        : `An exchange of ${giveSide} for ${getSide} has been started and is not complete yet.`, { size: 10.5 });
  if (r.problems?.length && r.outcome !== "not verified") { doc.gap(5); doc.para(`Not confirmed on chain: ${r.problems.join("; ")}.`, { size: 10, color: WARN }); }
  doc.gap(5);
  doc.para("The exchange was made directly between the two parties through public smart contracts on two blockchains. No exchange, bank, broker or other intermediary held the funds at any time: either both transfers happened, or neither did. Both transfers are recorded on public blockchains and anyone can check them with the references below.", { size: 10, color: "#333333" });

  // Key figures
  heading("Key figures");
  table([
    ["Status", done ? "Completed" : back ? "Refunded (no exchange)" : r.outcome === "not verified" ? "Not verified on chain" : "In progress", { bold: true, color: done ? GOOD : back ? WARN : INK }],
    ["Operation", sold ? "Sale of ROOT" : "Purchase of ROOT"],
    [sold ? "Amount sold" : "Amount bought", `${a.root} ROOT`, { bold: true }],
    [sold ? "Amount received" : "Amount paid", `${a.token} ${sym}`, { bold: true }],
    ["Price", `${a.pricePerRoot} ${sym} per ROOT`],
    ["Date", humanDate(when)],
    ["Time taken", r.quote?.takenAt && evm?.closedAt ? humanDuration(r.quote.takenAt, evm.closedAt) : ""],
    ["Networks", `${r.networks.iceroot} and ${r.networks.evm}`],
    ["Fees", "No service fee. Only the networks' own transaction costs."],
  ]);

  // Who and where
  heading("Addresses involved");
  table([
    ["Your IceRoot address", r.you.iceroot, { mono: true }],
    ["Your Ethereum address", r.you.evm, { mono: true }],
    ["Counterparty", "The liquidity provider (resolver) whose key signed the price quote. This receipt cannot show who controls that key:", {}],
    ["  on IceRoot", r.counterparty.iceroot, { mono: true }],
    ["  on Ethereum", r.counterparty.evm, { mono: true }],
    ["Smart contract used", r.networks.escrow, { mono: true }],
  ]);

  // How to check
  doc.addPage();
  doc.gap(-26);
  heading("How to check this receipt");
  const evmTx = sold ? evm?.closeTx : evm?.lockTx;
  const evmTxLink = sold ? evm?.closeTxLink : evm?.lockTxLink;
  const steps = [
    [`Open the Ethereum transaction below in a block explorer (for example Etherscan). It shows ${a.token} ${sym} ${sold ? `sent to your Ethereum address ${r.you.evm}` : `sent from your Ethereum address ${r.you.evm} into the smart contract`}.`, evmTx, evmTxLink],
    [`Look up the IceRoot lock below on the IceRoot network. It shows ${a.root} ROOT ${sold ? "moving from your IceRoot address to the counterparty" : "moving from the counterparty to your IceRoot address"}, with state "${ice?.state ?? "unknown"}".`, ice?.lockId, ice?.link],
    ["Both records carry the same code, called the hash lock. Whoever claimed one side had to publish a secret, and the SHA-256 of that secret equals the hash lock. That is the proof that the two transfers are one single exchange: neither could happen without the other.", r.hashLock, null],
    [`The Ethereum record must be a lock in the smart contract below, and that contract must be the published Tidelock escrow for ${r.networks.evm}. Its sender, recipient, amount and hash lock, and those of the IceRoot record, must be exactly the figures of this receipt, and the two sides must be different addresses. This document is made by the account holder's own device: if any of this does not check out on chain, it proves nothing.`, r.networks.escrow, null],
  ];
  steps.forEach(([txt, ref, uri], i) => {
    doc.need(70).gap(12);
    doc.rect(L, doc.y - 17, 17, 17, { fill: "#1f2a37" });
    doc.text(L + 5.2, doc.y - 12.4, String(i + 1), { font: "bold", size: 10, color: "#ffffff" });
    doc.gap(-3);
    doc.para(txt, { x: L + 28, width: Wd - 28, size: 10 });
    if (ref) { doc.gap(2); doc.para(ref, { x: L + 28, width: Wd - 28, font: "mono", size: 8.2, color: uri ? LINK : INK, uri }); }
  });
  if (r.secret) { doc.gap(4); doc.para(`Secret published by the claim: ${r.secret}`, { x: L + 28, width: Wd - 28, font: "mono", size: 8.2, color: "#333333" }); }

  // Checks
  heading("Checks on the counterparty");
  const cc = r.counterpartyChecks;
  doc.para(cc
    ? `Before the exchange, the counterparty's addresses were checked against sanctioned and high-risk addresses (sources: ${cc.sources.map((x) => SOURCE_LABEL[x] ?? x).join("; ")}). Result: ${cc.result}${cc.incomplete ? ` (incomplete: ${cc.incomplete})` : ""}, on ${humanDate(cc.at)}.`
    : "No check on the counterparty was recorded for this exchange.", { size: 10 });
  doc.gap(3);
  doc.para("The smart contract also refuses any lock for an address on its sanctions oracle, when one is configured.", { size: 9.5, color: DIM });

  heading("About this document");
  doc.para(`Generated on ${humanDate(r.generatedAt)} by the account holder with ${r.software}, from public blockchain data only. It is not issued by a bank, an exchange or any intermediary: its content can be verified by anyone on the two public blockchains, as described above. ${r.valuation}`, { size: 9.5, color: DIM });
  // Technical details
  doc.addPage();
  doc.gap(6);
  doc.text(L, doc.y - 6, "Technical details", { font: "bold", size: 16 });
  doc.gap(14);
  doc.para("For a reader who wants to verify every field on the two blockchains.", { size: 9.5, color: DIM });
  heading(`IceRoot side (${r.networks.iceroot})`);
  table(ice ? [
    ["Lock id", ice.lockId, { mono: true, uri: ice.link }],
    ["From", ice.from, { mono: true }],
    ["To", ice.to, { mono: true }],
    ["Amount", `${ice.amount} ROOT`],
    ["State", ice.state],
    ["Locked at block", String(ice.lockedAtHeight ?? "")],
    ["Closed at block", String(ice.closedAtHeight ?? "")],
    ["Hash lock", ice.hashLock, { mono: true }],
  ] : [["Lock", "not found"]]);
  heading(`Ethereum side (${r.networks.evm}, chain ${r.networks.evmChainId})`);
  table(evm ? [
    ["Lock id", evm.lockId, { mono: true }],
    ["Lock transaction", evm.lockTx, { mono: true, uri: evm.lockTxLink }],
    ["Locked at", humanDate(evm.lockedAt)],
    ["From", evm.from, { mono: true }],
    ["To", evm.to, { mono: true }],
    ["Amount", `${evm.amount} ${evm.tokenSymbol}`],
    ["State", evm.state],
    [evm.state === "refunded" ? "Refund transaction" : "Claim transaction", evm.closeTx, { mono: true, uri: evm.closeTxLink }],
    ["Closed at", humanDate(evm.closedAt)],
    ["Hash lock", evm.hashLock, { mono: true }],
  ] : [["Lock", "not found"]]);
  heading("Quote and link between the two sides");
  table([
    ["Quote signed by", r.quote?.signedBy, { mono: true }],
    ["Quote valid until", humanDate(r.quote?.validUntil)],
    ["First lock made", humanDate(r.quote?.takenAt)],
    ["Hash lock (SHA-256)", r.hashLock, { mono: true }],
    ["Secret", r.secret, { mono: true }],
    ["Swap id", r.swapId, { mono: true }],
  ]);

  return doc.bytes();
}
