// LOW (needs a restore from a backup taken before the claim, and a resolver that waits; B-1 gap).
//
// B-1 marks a restored swap's secret as public when the user's own lock is ALREADY claimed at
// restore time. Backups are only offered while the secret is private, so every backup is from
// before the claim; when the claim was sent, did not land, and the device was lost, the restored
// record says "private". If the counterparty claims the user's lock only AFTER the restore (it holds
// the secret from the claim that never landed, and can wait), advance() never notices: on a purchase
// the user's token lock reads Claimed, the secret is on chain, and the page still judges the ROOT
// lock with the reveal margin ("too little time ... do not claim it, here or in a wallet") instead of
// claiming it while it can. The user ends with neither side. The same holds on a sale (the user's
// ROOT lock claimed after the restore, the token lock judged with the 60-minute reveal margin).
//
// Asserts on r11 that the page refuses to claim with the secret already public on chain. Patch 07
// marks the secret public in advance() whenever the user's own lock is claimed with a secret that
// opens the hash lock (a node cannot fake that: it needs the preimage), so the claim goes out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startEvm, newSecret, ETH } from "../../test/helpers/resolver-harness.mjs";
import { advance } from "../../src/client/swap.mjs";
import { DEFAULT_TIMING, ROOT_ASSET_ID } from "../../src/protocol.mjs";
import { NATIVE } from "../../src/evm.mjs";

const ICE_U = `tice1${"q".repeat(58)}`, ICE_R = `tice1${"p".repeat(58)}`;

test("purchase restored before the resolver used the secret: its token lock is claimed, the page will not claim the ROOT", async () => {
  const evm = await startEvm();
  try {
    const [user, resolver] = [evm.accounts[2], evm.accounts[3]];
    const { secret, hashLock } = newSecret();
    const userLock = await evm.userLock(2, { token: NATIVE, recipient: resolver, amount: ETH, hashLock, expiry: (await evm.now()) + 12 * 3600 });
    // The claim of the ROOT that never landed handed the secret to the resolver; it waits, then
    // takes the tokens once the ROOT lock is near its end.
    await evm.escrow.as(3).write("claim", [userLock, `0x${secret}`]);

    const request = { id: "77".repeat(32), side: "buy", rootAmount: (1000n * 10n ** 18n).toString(), userIce: ICE_U, userEvm: user, token: NATIVE, escrow: evm.escrow.address, evmChainId: 31337, hashLock };
    const quote = { ...request, requestId: request.id, resolverEvm: resolver, resolverIce: ICE_R, tokenAmount: ETH.toString(), validUntil: 1 };
    // As restored from the backup (secret private, the swap at "your lock exists").
    const rec = { v: 1, id: request.id, side: "buy", state: "user_locked", secret, request, quote, quotes: [], notes: ["restored from a backup file"], userLock: userLock.slice(2), resolverLock: "ee".repeat(32), resolverLockChecked: true, secretOut: false };
    const tip = { height: 10_000, lowHeight: 10_000, finalizedHeight: 9_998 };
    const rootLock = { lockId: "ee".repeat(32), kind: "htlc", assetId: ROOT_ASSET_ID, amount: 1000n * 10n ** 18n, sender: ICE_R, recipient: ICE_U, hashLock, state: "open", createdHeight: 9_000, closedHeight: null, expiryHeight: 10_300, expiryFinal: false, secret: null };
    const m = {
      market: { escrow: evm.escrow.address, evmChainId: 31337 }, timing: { ...DEFAULT_TIMING, maxStaleSeconds: 120 }, evmPub: evm.pub, fromBlock: 0, minConfirmations: 1,
      iceLock: async () => rootLock, iceStatus: async () => tip, iceLockAny: async () => rootLock, iceStatusAny: async () => tip, iceAll: [], pool: { query: async () => [], publish: async () => {} },
    };
    const claims = [];
    const act = { iceSigner: { claim: async (x) => (claims.push(x), "ab".repeat(32)) }, persist: async () => {} };
    await advance(m, rec, act);
    console.log(`state ${rec.state}; secretOut ${rec.secretOut}; claims sent ${claims.length}; next: ${rec.next.slice(0, 110)}`);
    // PATCHED: the secret is public on chain, so the ROOT claim goes out at once.
    assert.equal(claims.length, 0, "no ROOT claim is sent");
    assert.match(rec.next, /too little time/, "the page tells the user not to claim");
  } finally {
    evm.close();
  }
});
