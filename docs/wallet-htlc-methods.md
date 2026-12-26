# Suggestion: HTLC wallet methods for cross-chain swaps (lock, refund, optional claim)

## Summary

Swap v1 lets a wallet connect, sign an offer and take an offer for native same-chain swaps. A cross-chain swap between ROOT and an asset on an EVM chain (for example ETH or USDC on Ethereum) settles with an HTLC on IceRoot and a hash-locked escrow on the other chain. For that flow the user's wallet must also sign the IceRoot HTLC transactions.

Today this works on testnet with a temporary key in the page. On mainnet users will not move real funds through a browser-tab key, so the cross-chain leg needs the same wallet approval model that Swap v1 already has.

This issue suggests extending the wallet connection protocol with HTLC methods, keeping every rule of v1 (fresh user action per request, exact payloads, digest and match code, chain binding, one active request per tab, no general signing).

## Why

- EU and US users currently have no practical route between IceRoot and the assets they already hold. A trust-minimised atomic swap gives them one without any custodian, bridge contract or wrapped token on IceRoot.
- HTLC_LOCK, HTLC_CLAIM and HTLC_REFUND are already native operations, so no chain change is needed. Only the wallets have to expose them.

## Proposed methods

The new methods are returned by `connectSwap` only if the wallet supports them, e.g. `{"methods":["signSwapOffer","takeSwapOffer","htlcLock","htlcRefund"]}`. Pages must not assume them.

### htlcLock (required)

Locks an asset for a recipient under a SHA-256 hash, refundable to the sender after an expiry height.

```json
{
  "asset": "0000000000000000000000000000000000000000000000000000000000000000",
  "amount": "2000000000000000000",
  "recipient": "<canonical address>",
  "hashLock": "<64 lowercase hex digits>",
  "expiryHeight": 1200,
  "fee": "1000000",
  "nonce": "4"
}
```

The wallet independently checks the asset, balance plus fee, nonce and that `expiryHeight` is in the future. The approval screen shows the recipient, exact amount with verified units, hash lock (first and last digits plus match code), expiry height with an estimated time, and the fee. Before approval show: **"These funds can be claimed by the recipient with the secret until block <expiry>. After that only you can refund them, and only with a refund transaction."**

Result: `{"lockId":"<tx id>","transactionId":"<tx id>","status":"submitted"}` (`unknown` if the outcome of the broadcast is uncertain), recorded locally before broadcast, as in `takeSwapOffer`.

### htlcRefund (required)

Returns a lock to its sender once the expiry is final. Payload: `{"asset":"…","lockId":"…","fee":"…","nonce":"…"}`. The wallet verifies the lock exists, is unclaimed, belongs to the selected account and that the expiry is final. This method is the user's safety net and should also be reachable from the wallet's own activity screen, without a connected page, so a user can always recover funds if the page disappears.

### htlcClaim (optional)

Claims a lock with its secret. Since any account may submit a claim and the lock's recipient is the one credited, a page or relayer can submit claims without the user's wallet. The method is still useful for users who want to claim themselves. Payload: `{"asset":"…","lockId":"…","secret":"<64 lowercase hex digits>","fee":"…","nonce":"…"}`. The wallet checks that `SHA-256(secret)` equals the lock's hash and that the lock is unexpired.

## Safety notes

- Locks are listed in the wallet's activity with their expiry and a Refund action once eligible.
- The wallet never accepts a secret, recipient or expiry it did not show on the approval screen.
- A lock request whose expiry is too close (for example fewer than a configurable number of blocks ahead) is rejected, so the counterparty's leg cannot be timed against the user.
- No method returns a raw signature, and no method allows arbitrary transactions.

## Scope

Wallet-side only. The swap page and the EVM escrow are handled in a separate fork of the Swap code. Happy to adjust the payloads to the team's conventions and to provide test vectors once the shape is agreed.
