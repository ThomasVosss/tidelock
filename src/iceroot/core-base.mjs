// The IceRoot core: the official SDK's WebAssembly module (the one the Go SDK embeds), driven over
// its JSON interface. Keys live in the module's memory; JavaScript only holds handles. This file is
// platform-neutral: core.mjs loads the module in Node, core-web.mjs in a browser.

const MAX_JSON = 16 << 20;
const utf8 = new TextEncoder();
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export const ROOT_ASSET_ID = "0".repeat(64);

export class IceRootError extends Error {
  constructor(code, message, details) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
  }
}

export class IceRootCore {
  #ex;
  #closed = false;
  /**
   * The largest fee, in ROOT base units, this core signs for one transaction. The fee schedule comes
   * from the relay a transaction is built against, so a relay that lies about it could make a signer
   * pay its balance away: nothing above this ceiling is signed. Default 5 ROOT.
   */
  maxFee = 5n * 10n ** 18n;

  /** Wraps an instantiated module's exports. Use the loader for the platform (core.mjs, core-web.mjs). */
  constructor(exports) {
    this.#ex = exports;
  }

  /** Calls one operation of the module. Throws IceRootError for a refusal. */
  call(op, args = {}) {
    if (this.#closed) throw new IceRootError("RuntimeClosed", "runtime is closed");
    const data = utf8.encode(JSON.stringify({ ...args, op }));
    if (data.length > MAX_JSON) throw new IceRootError("InvalidArgument", "request exceeds 16 MiB");
    const ex = this.#ex;
    try {
      const ptr = Number(ex.sdk_alloc(data.length));
      if (!ptr) throw new Error("input allocation failed");
      new Uint8Array(ex.memory.buffer, ptr, data.length).set(data);
      const result = BigInt.asUintN(64, BigInt(ex.sdk_call()));
      const outPtr = Number(result >> 32n);
      const size = Number(result & 0xffffffffn);
      if (size === 0 || size > MAX_JSON) throw new Error("invalid output size");
      const text = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, outPtr, size).slice());
      const envelope = JSON.parse(text);
      if (envelope.error) throw new IceRootError(envelope.error.code, envelope.error.message, envelope.error.details);
      return envelope.result;
    } catch (e) {
      if (e instanceof IceRootError) throw e;
      this.close(); // a trap leaves the module in an unknown state: never reuse it
      throw new Error(`IceRoot core call ${op} failed: ${e.message}`);
    } finally {
      data.fill(0);
      if (!this.#closed) {
        ex.sdk_clear();
        ex.sdk_wipe_stack();
      }
    }
  }

  /** Wipes the module's memory. Every key handle is gone afterwards. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    new Uint8Array(this.#ex.memory.buffer).fill(0);
  }

  // ---------------------------------------------------------------- chain and keys

  /**
   * Loads a chain from its network description (network.json text) under a profile that pins the
   * chain id and genesis hash, and lists the relays.
   */
  loadChain({ network, chainId, genesisHash, relays = [] }) {
    const profile = {
      id: "id-devnet", backend: "iceroot", keyScheme: "slip10-mldsa65", coinType: 1,
      api: { relays }, chain: { chainId: String(chainId), genesisHash },
    };
    const out = this.call("idChainLoad", { profile, network: JSON.parse(network) });
    return { handle: out.handle, profile, ...out.summary };
  }

  /** Derives the account key m/44'/1'/account'/0'/index' of a recovery phrase. */
  keyFromPhrase(chain, phrase, { account = 0, index = 0, passphrase = "" } = {}) {
    const phraseBytes = utf8.encode(phrase.trim().normalize("NFKD"));
    const phraseHex = toHex(phraseBytes);
    phraseBytes.fill(0);
    const passphraseHex = toHex(utf8.encode(passphrase));
    const out = this.call("idKeyPhrase", { profile: chain.profile, hrp: chain.hrp, phraseHex, account, index, passphraseHex });
    return { handle: out.handle, address: out.address, publicKey: out.publicKey };
  }

  /** The key of a 32-byte seed (64 hex digits), as the devnet fixtures and validator keys give it. */
  keyFromSeed(chain, seedHex) {
    const out = this.call("idKeySeed", { hrp: chain.hrp, seed: seedHex });
    return { handle: out.handle, address: out.address, publicKey: out.publicKey };
  }

  releaseKey(key) {
    this.call("idKeyRelease", { key: key.handle });
  }

  // ---------------------------------------------------------------- hash locks

  /** A fresh 32-byte secret from the module's CSPRNG, as 64 hex digits. */
  newSecret() {
    return this.call("idHtlcSecretNew");
  }

  /** SHA-256 of the secret: the hash lock both chains use. */
  hashLock(secretHex) {
    return this.call("idHtlcHashLock", { secret: secretHex });
  }

  // ---------------------------------------------------------------- transactions

  #draft(op, chain, sender, nonce, ctx, args) {
    const options = { memo: ctx.memo ?? "", assets: true };
    const call = { ...args, chain: chain.handle, sender, nonce: String(nonce), options };
    if (ctx.configuration) call.configuration = ctx.configuration;
    if (ctx.networkFees) call.networkFees = ctx.networkFees;
    if (!ctx.configuration) call.offline = { assetFees: true, assets: true, timeLocks: true, htlc: true, swaps: true };
    return this.call(op, call);
  }

  #sign(draft, key) {
    try {
      const fee = draft.preview?.fee;
      if (fee == null || !/^\d+$/.test(String(fee))) throw new IceRootError("FeeUnknown", "the draft does not state its fee: not signed");
      if (BigInt(fee) > BigInt(this.maxFee)) throw new IceRootError("FeeTooHigh", `fee ${fee} is above the ceiling ${this.maxFee}: not signed (the relay's fee schedule may be wrong)`);
      return this.call("idDraftSign", { draft: draft.handle, signers: [{ member: 0, key: key.handle }] });
    } finally {
      this.call("idDraftRelease", { draft: draft.handle });
    }
  }

  /** Signs HTLC_LOCK. The lock id is the transaction id. */
  htlcLock(chain, key, nonce, ctx, { asset = ROOT_ASSET_ID, recipient, amount, hashLock, expiryHeight }) {
    const draft = this.#draft("idDraftHtlcLock", chain, key.address, nonce, ctx, {
      asset, recipient, amount: String(amount), hashLock, expiryHeight,
    });
    const signed = this.#sign(draft, key);
    return { id: signed.id, lockId: draft.escrowIds?.[0] ?? signed.id, bytes: signed.bytes, fee: draft.preview?.fee };
  }

  /** Signs HTLC_CLAIM. Anyone may submit a claim: the lock's recipient is credited. */
  htlcClaim(chain, key, nonce, ctx, { asset = ROOT_ASSET_ID, lockId, secret }) {
    const draft = this.#draft("idDraftHtlcClaim", chain, key.address, nonce, ctx, { asset, lockId, secret });
    const signed = this.#sign(draft, key);
    return { id: signed.id, bytes: signed.bytes, fee: draft.preview?.fee };
  }

  /** Signs HTLC_REFUND (the lock's sender only, once its expiry is final). */
  htlcRefund(chain, key, nonce, ctx, { asset = ROOT_ASSET_ID, lockId }) {
    const draft = this.#draft("idDraftHtlcRefund", chain, key.address, nonce, ctx, { asset, lockId });
    const signed = this.#sign(draft, key);
    return { id: signed.id, bytes: signed.bytes, fee: draft.preview?.fee };
  }

  /** Signs a plain ROOT transfer (used to fund accounts in tests and tools). */
  transfer(chain, key, nonce, ctx, outputs) {
    const draft = this.#draft("idDraftTransfer", chain, key.address, nonce, ctx, {
      outputs: outputs.map((o) => ({ address: o.address, amount: String(o.amount) })),
    });
    const signed = this.#sign(draft, key);
    return { id: signed.id, bytes: signed.bytes, fee: draft.preview?.fee };
  }

  /** Decodes signed transaction bytes into the chain's summary view. */
  decode(chain, bytesHex) {
    return this.call("idTransactionDecode", { chain: chain.handle, bytes: bytesHex });
  }
}

/** ROOT amounts: 18 decimals, as bigint base units. */
export const Root = {
  parse(text) {
    const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(String(text).trim());
    if (!m) throw new Error(`not a ROOT amount: ${text}`);
    return BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0");
  },
  format(units, maxFraction = 6) {
    const u = BigInt(units);
    const whole = u / 10n ** 18n;
    let frac = (u % 10n ** 18n).toString().padStart(18, "0").slice(0, maxFraction).replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  },
};
