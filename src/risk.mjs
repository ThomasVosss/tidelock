// Counterparty risk checks: decides whether an EVM address should take part in a swap, so that ETH or
// USDC tied to sanctions, mixers or thefts does not end up in a lock. Used by resolvers (on the
// user's address) and by the web app (on the resolver's address). Platform-neutral: no file access.
//
// Sources, each optional, checked in this order:
//  1. the escrow's sanctions oracle (escrow.isScreened). The contract enforces it on every new lock
//     anyway; checking first stops a swap before anyone locks.
//  2. risk lists: known mixer contracts, sanctioned and stolen-funds addresses (data/risk-list.json,
//     plus any list the operator adds). An address on a list is refused.
//  3. exposure through an explorer API (Etherscan's v2 API or a compatible one): the address's recent
//     transactions, internal transactions and token transfers are read, and an address that dealt
//     directly with a listed address is refused. One hop only: a paid risk service follows funds
//     through more hops.
//  4. a screening API that answers about one address (for example a sanctions API, or a paid risk
//     API with exposure scores).
//
// A check that cannot complete refuses when failClosed is set (the default for resolvers): an
// outage never lets an unchecked address through. Results are cached.
import { ESCROW_ABI } from "./evm.mjs";

const lc = (a) => String(a).toLowerCase();

/**
 * Parses a downloaded risk list: one address per line (anything after # is a comment), or JSON (an
 * array of addresses or of { address, label }, or { entries: [...] }). Lines that are not EVM
 * addresses are skipped, so lists of several chains can be used as they are.
 */
export function parseRiskList(text, label = "listed") {
  const t = String(text).trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    const j = JSON.parse(t);
    const arr = Array.isArray(j) ? j : j.entries ?? j.addresses ?? [];
    return arr.map((x) => (typeof x === "string" ? { address: x, label } : { address: x.address, label: x.label ?? label })).filter((x) => /^0x[0-9a-fA-F]{40}$/.test(x.address ?? ""));
  }
  return t.split("\n").map((l) => l.split("#")[0].trim()).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)).map((address) => ({ address, label }));
}

/** Free sources a resolver can add as risk.listUrls or risk.api. Check each URL before relying on it. */
export const FREE_SOURCES = Object.freeze({
  // Chainalysis' free sanctions screening API (a free key from chainalysis.com): one address per call.
  chainalysisApi: { url: "https://public.chainalysis.com/api/v1/address/{address}", header: "X-API-Key", flaggedField: "identifications" },
  // The US Treasury's sanctioned crypto addresses, extracted from the SDN list and kept as plain text.
  ofacEthList: "https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/lists/sanctioned_addresses_ETH.txt",
});

/** Turns list entries ({ address, label } or plain address strings) into a Map address -> label. */
export function riskIndex(...lists) {
  const m = new Map();
  for (const list of lists) {
    for (const x of list ?? []) {
      const a = typeof x === "string" ? x : x?.address;
      if (/^0x[0-9a-fA-F]{40}$/.test(a ?? "")) m.set(lc(a), typeof x === "string" ? "listed" : x.label ?? "listed");
    }
  }
  return m;
}

/**
 * @param {object} o
 * @param {object} [o.pub]        viem public client of the EVM chain (for the escrow's oracle)
 * @param {string} [o.escrow]     the escrow address
 * @param {Map}    [o.listed]     riskIndex(...) of listed addresses
 * @param {object} [o.explorer]   { url, chainId, apiKey, maxRows } of an Etherscan v2 compatible API
 * @param {object} [o.api]        { url (with {address}), header, apiKey, flaggedField, timeoutMs }
 */
export function makeRiskChecker({ pub = null, escrow = null, listed = new Map(), explorer = null, api = null, failClosed = true, cacheSeconds = 600, fetchImpl = (...a) => globalThis.fetch(...a), log = () => {} } = {}) {
  const ttl = cacheSeconds * 1000;
  const cache = new Map();

  let oracleOn = null; // whether the escrow has a sanctions oracle at all (fixed at its deployment)
  async function hasOracle() {
    if (!pub || !escrow) return false;
    if (oracleOn === null) {
      const o = await pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "sanctions" }).catch(() => "0x1"); // unknown: check anyway
      oracleOn = !/^0x0{40}$/i.test(o);
    }
    return oracleOn;
  }

  async function oracle(address) {
    if (!(await hasOracle())) return null;
    const hit = await pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "isScreened", args: [address] });
    return hit ? "listed by the sanctions oracle" : null;
  }

  async function explorerRows(address, action) {
    const u = new URL(explorer.url);
    u.searchParams.set("chainid", String(explorer.chainId));
    u.searchParams.set("module", "account");
    u.searchParams.set("action", action);
    u.searchParams.set("address", address);
    u.searchParams.set("page", "1");
    u.searchParams.set("offset", String(explorer.maxRows ?? 200));
    u.searchParams.set("sort", "desc");
    if (explorer.apiKey) u.searchParams.set("apikey", explorer.apiKey);
    const res = await fetchImpl(u.toString(), { signal: AbortSignal.timeout(explorer.timeoutMs ?? 15_000) });
    if (!res.ok) throw new Error(`explorer answered ${res.status}`);
    const body = await res.json();
    if (body.status === "1") return body.result;
    if (body.status === "0" && /no transactions found/i.test(body.message ?? "")) return [];
    throw new Error(`explorer: ${body.message ?? "unexpected answer"}${typeof body.result === "string" ? ` (${body.result})` : ""}`);
  }

  async function exposure(address) {
    if (!explorer?.url || !listed.size) return null;
    const a = lc(address);
    for (const action of ["txlist", "txlistinternal", "tokentx"]) {
      for (const row of await explorerRows(address, action)) {
        const other = lc(row.from) === a ? lc(row.to) : lc(row.from);
        const label = listed.get(other) ?? listed.get(lc(row.contractAddress ?? ""));
        if (label && other !== a) return `dealt directly with ${label} (${other})`;
      }
    }
    return null;
  }

  async function viaApi(address) {
    if (!api?.url) return null;
    const res = await fetchImpl(api.url.replace("{address}", address), {
      headers: { accept: "application/json", ...(api.apiKey ? { [api.header ?? "X-API-Key"]: api.apiKey } : {}) },
      signal: AbortSignal.timeout(api.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`screening API answered ${res.status}`);
    const body = await res.json();
    const v = (api.flaggedField ?? "identifications").split(".").reduce((x, k) => (x == null ? x : x[k]), body);
    const flagged = Array.isArray(v) ? v.length > 0 : Boolean(v);
    return flagged ? "flagged by the screening API" : null;
  }

  /** @returns {Promise<{ ok: boolean, reason?: string, checked: string[] }>} */
  async function check(address) {
    const a = lc(address);
    const cached = cache.get(a);
    if (cached && cached.until > Date.now()) return cached.result;
    const checked = [];
    let result;
    if (listed.has(a)) {
      result = { ok: false, reason: `on a risk list: ${listed.get(a)}`, checked: ["lists"] };
    } else {
      try {
        checked.push("lists");
        let reason = null;
        if (await hasOracle()) checked.push("sanctions oracle");
        reason ??= await oracle(address);
        if (!reason && explorer?.url && listed.size) checked.push("direct exposure");
        reason ??= await exposure(address);
        if (!reason && api?.url) checked.push("screening API");
        reason ??= await viaApi(address);
        result = reason ? { ok: false, reason, checked } : { ok: true, checked };
      } catch (e) {
        log(`risk check of ${address} could not complete: ${e.message}`);
        if (failClosed) return { ok: false, reason: "risk check unavailable, try again later", checked }; // not cached
        result = { ok: true, checked, incomplete: e.message };
      }
    }
    cache.set(a, { result, until: Date.now() + ttl });
    if (!result.ok) log(`refused ${address}: ${result.reason}`);
    return result;
  }

  return { check };
}

/** Known sanctions oracles (Chainalysis). Test networks have none. */
export const SANCTIONS_ORACLES = {
  1: "0x40C57923924B5c5c5455c48D93317139ADDaC8fb", // Ethereum
  8453: "0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B", // Base
};
