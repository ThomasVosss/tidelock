# Tidelock

Atomic swaps between ROOT on the IceRoot network and ETH or USDC on Ethereum, with nobody in the
middle. Open-source software that works with the IceRoot network.

> **Status: public testnet beta** (IceRoot testnet and Ethereum Sepolia). The code has been through
> five rounds of adversarial review and static analysis of the escrow (see Security review), but
> no paid external audit. Use it with test funds; on mainnet, only with amounts you can afford to lose.

## Try it

| | |
|---|---|
| App | **https://tidelock.eth.limo** (the ENS name `tidelock.eth` points to the IPFS build below) |
| IPFS build (v0.6.1) | `bafybeife4ax5cssumh7ffsg4blp4cjsbkwrr2irdbq7mo2z4zjjuisjaqa`, also at `https://<CID>.ipfs.<subdomain gateway>` |
| Networks | IceRoot testnet (chain 17668) and Ethereum Sepolia |
| Escrow (Sepolia) | `0x0d972f69923d4943a6eee3fe78ebecc666a6b354` |
| Test resolver | `0x4A32A8C072c375f941542Ad42027a33c71f66A4E` / `tice1up47p0mr425jf3ufl8lml4tw0fyza9kzmp56c9zf42zwmsm6f2rq3p7zmp` |

You need test ROOT (from the IceRoot testnet faucet) and Sepolia ETH. Open the app only from its own
origin: the page refuses to run on a path-style gateway (`…/ipfs/<cid>/`), where every site shares one
origin and could read its storage. Anyone can run another resolver: see `docs/RUN-A-RESOLVER.md`.

- **No bridge, no wrapped token.** ROOT never leaves IceRoot. It changes owner there, in exchange for
  ETH or USDC that changes owner on Ethereum, and one secret ties the two together.
- **No custody.** Every lock is made by its owner and goes either to its recipient (with the secret,
  before expiry) or back to its owner (after expiry). Nobody else can move it.
- **No operator.** The escrow contract has no owner and no administrator; the web app is a static
  page that runs in the user's browser and can be served from IPFS; quotes come from independent
  resolvers through open relays. There is no server that has to stay up, and none that can stop a
  swap halfway.
- **No fees.** The contract takes nothing. A resolver earns the difference between its buy and sell
  prices, shown upfront in its quote. Each party pays its own network gas.
- **Screened counterparties.** The escrow refuses a lock whose sender or recipient is on the
  sanctions oracle; resolvers and the app also check known mixer contracts and, optionally, direct
  exposure to them through an explorer API.
- **Documents on request.** A receipt for each swap and a provenance report for an IceRoot address,
  made in the browser from public chain data, for an accountant or a bank.

## How a swap works

One secret, two locks. The party that locks first makes the secret and locks for longer; the party
that locks second locks for less time. When the first party claims the second lock, the claim
reveals the secret, and the second party uses it to claim the first lock.

```
SELL ROOT                                         BUY ROOT
user                       resolver               user                       resolver
 |  1. lock ROOT on IceRoot   |                    |  1. lock ETH or USDC     |
 |     for the resolver, 8 h  |                    |     for the resolver,12 h|
 |--------------------------->|                    |------------------------->|
 |  2. lock ETH/USDC on       |                    |  2. lock ROOT on IceRoot |
 |     Ethereum for the user  |                    |     for the user, 3 h    |
 |<---------------------------|                    |<-------------------------|
 |  3. claim: reveals secret  |                    |  3. claim: reveals secret|
 |  4. resolver claims ROOT   |                    |  4. resolver claims ETH  |
```

If anything stops halfway, each lock goes back to its owner after its expiry. The worst outcome for
an honest party is waiting for its refund.

### The board

Before any lock, the parties agree on the terms through signed messages on open relays (the Nostr
event format, so any public Nostr relay can carry them, and anyone can run one more with
`src/relay/server.mjs`):

| Message | From | What it says |
|---|---|---|
| ANNOUNCE | resolver | its EVM and IceRoot addresses, its board key (bound to its EVM key by a signature) and indicative prices. This is the public registry of resolvers |
| REQUEST | user | side, ROOT amount, the user's two addresses, the hash lock of a secret only the user holds |
| QUOTE | resolver | every term of both locks for that request, signed with its EVM key |
| TAKE | user | "I took this quote and made the first lock": the lock id |
| LOCKED | resolver | "I made the second lock": the lock id |

The board carries messages; it decides nothing about money. Each party checks the chains itself
before it moves funds (`src/protocol.mjs`). A missing or false message can at worst delay a swap, and
both parties also find the locks on chain by their hash lock when a message does not arrive.

### What each party checks before it moves money

| Who | Before | Checks |
|---|---|---|
| User | taking a quote | the quote answers its request with the same terms, is signed by the resolver's EVM key, comes from the board key in the resolver's registry entry, is still valid, and the resolver's address passes the risk checks |
| Resolver | locking ETH/USDC (sell) | the user's ROOT lock is open, final, for the resolver, from the request's address, the exact amount and hash lock, and expires late enough to leave the resolver its safety window. Read from several IceRoot relays, which must agree |
| User | revealing the secret (sell) | the resolver's lock is open, for the user, from the resolver, the quoted token and amount, confirmed one block past the confirmation depth, and has at least 60 min left; on mainnet the lock must look the same through a second, separate node; the claim is never simulated through a node (that would hand it the secret): every condition is checked from chain state |
| Resolver | locking ROOT (buy) | the user's token lock is open, confirmed, for the resolver, from the request's address, the quoted token and amount, and expires late enough; IceRoot finality is no more than 150 blocks behind; no earlier ROOT lock of its own exists for that hash lock |
| User | claiming ROOT (buy) | the resolver's ROOT lock is open, final, for the user, from the resolver, the exact amount and hash lock, with at least 450 blocks (about 1 h) before its expiry, as every configured IceRoot relay reports it (they must agree) |

### Default timing (IceRoot test network, 8-second blocks)

| | |
|---|---|
| The user's ROOT lock (sell) | 3,600 blocks, about 8 h |
| The resolver's ROOT lock (buy) | 1,350 blocks, about 3 h |
| The user's token lock (buy) | 12 h |
| The resolver's token lock (sell) | 3 h |
| Safety window between the two expiries | 2 h, plus up to 4 h for an IceRoot stall |
| The user reveals only with at least | 60 min left |

A swap usually completes in 10 to 30 minutes: most of it is waiting for IceRoot finality.

## Components

| Path | What it is |
|---|---|
| `contracts/SwapEscrow.sol` | The Ethereum escrow: `lock`, `claim`, `refund` (and `claimTo` / `refundTo` for a party that a token no longer pays), SHA-256 hash lock, ETH and ERC-20. No owner, no fee, no pause. The accepted tokens, the largest amount per lock and the sanctions oracle are fixed at deployment |
| `src/board/` | The board: signed events (`nostr.mjs`) and the five messages (`events.mjs`) |
| `src/relay/server.mjs` | A board relay anyone can run (NIP-01, NIP-11, NIP-40), with optional persistence |
| `src/client/swap.mjs` | The user's side of a swap, shared by the web app and the tests |
| `src/client/report.mjs` | Receipts and provenance reports, made on the user's device |
| `src/resolver/bot.mjs` | A resolver: announces, quotes, locks only after its checks pass, claims as soon as the secret is public, refunds its own expired locks. It writes each step to its state file before taking it, so a restart never locks twice |
| `src/risk.mjs`, `data/risk-list.json` | Counterparty checks: the sanctions oracle, risk lists, direct exposure through an explorer API, a screening API |
| `src/iceroot/` | The official IceRoot SDK core (WebAssembly, checksum pinned) with a loader for Node and one for browsers, and clients of the node API and the indexer |
| `src/protocol.mjs` | The protocol's rules: what each party signs and every check before a lock or a reveal. Pure functions |
| `web/` | The web app: one static page, built into `web/dist` |

## Run the tests

```sh
npm install
npm test                 # contracts, protocol, board and relay, risk checks, the IceRoot core
```

End-to-end on local networks (needs a development build of Heartwood Core):

```sh
heartwood devnet --dir /tmp/devnet init --validators 1 --address-prefix 127.49.0 --rounds-by-slot --fields-from \
  --milestone-entry '1:finality.rulesFrom=true' --milestone-entry '1:finality.electionCheckRounds=1' \
  --milestone-entry '1:seedbed.assets=true' --milestone-entry '1:seedbed.timeLocks=true' \
  --milestone-entry '1:seedbed.htlc=true' --milestone-entry '1:seedbed.swaps=true' \
  --milestone-entry '1:htlc.minLockBlocks=10' --milestone-entry '1:timeLocks.maxEntries=256' \
  --milestone-entry '1:timeLocks.minEntryWholeUnits=1' \
  --milestone-entry '1:dynamicFees.addonBytes={"assetCreate":2400000,"assetExit":0,"assetMetadataUpdate":32000,"authorityAccept":32000,"authorityCancel":32000,"authorityPropose":32000,"authorityRenounce":32000,"timeLockTransfer":32000,"timeLockClaim":0,"htlcLock":32000,"htlcClaim":0,"htlcRefund":0,"swap":0}'
heartwood devnet --dir /tmp/devnet start
npx hardhat node                                  # in a second terminal
node scripts/e2e.mjs /tmp/devnet                  # the swaps through the client
node scripts/browser-e2e.mjs /tmp/devnet          # one swap through the web page, in headless Chrome
```

`docs/TESTING.md` explains a test on the public networks (IceRoot testnet and Ethereum Sepolia) from
your own wallet, and `docs/PUBLISHING.md` how to publish the page on IPFS under a name controlled by
a multisig.

## Screening

1. **On chain, in the escrow.** `lock` reverts (`Screened`) when its sender or recipient is listed by
   the sanctions oracle fixed at deployment, and (`ScreeningUnavailable`) when the oracle cannot
   answer. On Ethereum the deploy script uses the Chainalysis oracle
   (`0x40C57923924B5c5c5455c48D93317139ADDaC8fb`); test networks have none.
2. **Resolvers** check the user's address before quoting, with free sources only if they like:
   - the escrow's sanctions oracle;
   - risk lists: `data/risk-list.json` (known mixer contracts), the US sanctions list of Ethereum
     addresses downloaded every few hours (`risk.listUrls`), and their own file;
   - with a free Etherscan key, whether the address dealt directly with a listed one;
   - with a free Chainalysis key, Chainalysis' sanctions API.
   By default a check that cannot complete refuses.
3. **The web app** checks each quoting resolver's address the same way before the user takes a
   quote (the keys are optional and stay in the browser), and records the result in the swap.

## Traceability

Every swap leaves a trail that anyone can check on the two public chains, and the app writes it down
on request:

- **Receipt** (per swap, a printable PDF and JSON): both locks with their transactions, amounts, addresses and
  times; the common SHA-256 hash lock and the secret that opened both; who signed the quote; the
  counterparty checks and when they ran.
- **Provenance report** (per IceRoot address, for a period): every credit the IceRoot indexer knows,
  by origin (genesis allocation, validator rewards and donations, transfers, swaps), with totals,
  plus the swaps made from this device and the EVM address each one paid.

Together they document the path: received on IceRoot (provenance) → exchanged in one atomic swap
(receipt) → arrived at the EVM address the user then takes to an exchange.

A plain claim or refund of an open lock is never affected by a later listing: it stays claimable by
its recipient and refundable to its sender, so nobody's funds can be trapped by a list. Only the
redirecting variants (`claimTo`, `refundTo`) screen the address they pay. (USDC itself can freeze an
address at the token level; that is Circle's control, outside this contract.)

What screening cannot do: a list only names known addresses, and the explorer check looks one hop
back. A paid risk service follows funds further; a resolver can plug one in as its screening API.

## Security review

The code went through five rounds of adversarial review on local networks and a real IceRoot devnet:
the escrow, malicious resolvers against users and malicious users against resolvers, the board and
its signatures, the IceRoot side, resolver operations (restarts, backups, relays), two model checks
of both state machines, regression hunts on every fix, chaos campaigns with over a hundred hostile
actors and injected faults, and Slither and Mythril on the escrow. `docs/AUDIT.md` lists every
finding and its fix; `docs/AUDIT-FILES.md` explains the `audit*` folders, which hold a
proof-of-concept test per finding: after the fixes each of them fails at the step that showed the
problem.
`docs/AUDIT.md` lists the findings, what changed, and what held up.

What the software now enforces, among the rest:

- **IceRoot state is what every configured relay reports.** The tip, the finalized height and every
  lock are read from all of them and must agree; a status that is not synced, not recent, on
  another chain, or ahead of the slots since the network's epoch is refused. Claims and refunds go
  to every relay. Mainnet requires two independent relays (`ice.minRelays`).
- **A fee ceiling.** Nothing is signed on IceRoot with a fee above `ice.maxFee` (default 5 ROOT).
- **A user's swap is done only when the user's own claim paid the user**, read on chain. Once the
  secret has left the device, the claim is sent again until it lands.
- **A lock named on the board is a hint, never trusted**: it is accepted only if it carries the
  swap's hash lock, from the resolver, for the user.
- **Resolvers reserve before they await**: a hash lock and its inventory are taken before any
  network call, so two requests at once can never share them; quotes nobody took may hold at most
  half the inventory (`maxUntakenShare`); a quote needs proof of funds (the user holds what it would
  lock), at most two open quotes per paying address, and a small proof of work in the request
  (`maxQuotesPerMinute` caps the total); a quote is honoured until two minutes after its validity,
  reserves its inventory for exactly that long, and a lock made later is not funded. The price is
  checked again before funding (`repriceToleranceBps`), and an HTTP price comes from several
  sources with freshness, agreement and jump bounds.
- **Time on both chains.** A purchase's token lock (12 h) outlasts the ROOT lock even with IceRoot
  1.5x slower than its slots and stalled for 4 h; the user reveals with at least 1 h left on either
  chain; an Ethereum claim that does not land is replaced with higher fees; claims and refunds are
  sent again until they land, through any relay that answers.
- **Quotes far from the resolver's own announced price are dropped** (`maxQuoteDeviationBps`,
  default 1 %), and a request may carry the user's own limit.
- **Relay limits per client address** (connections, events, REQ messages), a total event budget,
  and only the proxy's own `X-Forwarded-For` entry is trusted behind `--behind-proxy`.

## Known limits

- The escrow has had an adversarial review and static analysis (see Security review), not a paid external audit. It is small on purpose, and each deployment caps the
  amount per lock; keep the caps low until it has run for a while.
- Signing the IceRoot side from a connected wallet needs wallet support for hash locks (lock, claim,
  refund). Until the wallets have it, the app shows the values to enter in the IceRoot desktop
  wallet, or, on test networks only, signs with a key kept in the browser tab.
- Public Nostr relays may limit or drop events of unknown kinds. A deployment should list several,
  including at least one relay run by the community for this board.
- Free public Ethereum nodes keep only recent event history (about a day and a half on Sepolia's
  public node), so the app and the resolver look back `evm.logLookbackBlocks` blocks (9,000 by default,
  about 30 hours). A swap lives for hours, so this is enough; a receipt for a swap older than that needs
  a node with full history in the config. `evm.logChunkBlocks` splits event queries for nodes that
  answer only a few blocks at a time.
- A finality stall on IceRoot delays claims; the safety windows cover hours of delay, not days.
- A swap takes about as long as IceRoot finality, about 10 minutes on the test network: the
  resolver locks only once the user's lock is final.
- Behind `--behind-proxy`, the relay must be reachable only through the proxy: a client that reaches
  it directly can name any address in `X-Forwarded-For`.
- Screening of the IceRoot address that receives ROOT on a purchase uses the resolver's own list
  (`risk.iceListFile`); there is no public IceRoot sanctions source yet.

## Decentralisation

Nobody runs Tidelock, and nobody can stop it:

- **The escrow** is a contract with no owner, no fee, no pause and no upgrade.
- **The app** is a folder of static files. It is published on IPFS, and anyone can pin the same
  copy, check it against a build of the source (`SHA256SUMS`) or serve their own. See
  `docs/PUBLISHING.md`.
- **The board** runs on public Nostr relays. Anyone can run one more (`node src/relay/server.mjs`)
  and add it to the list.
- **Prices** come from independent resolvers. Anyone can run one: see `docs/RUN-A-RESOLVER.md`.

What still needs someone: resolvers with inventory, the public IceRoot and Ethereum endpoints the
app reads (any can be swapped in the config), and people pinning the page.

## Run a resolver

See `docs/RUN-A-RESOLVER.md`: it takes about half an hour on a small server, with test keys and
test funds. On mainnet, running a resolver means trading your own capital with the public, which
in many countries needs a licence.

## Running more than one resolver

Give every resolver process its own IceRoot key and its own state file. Two processes that share an
IceRoot key (for example one per escrow during a migration) cannot tell which of them a sale's ROOT
lock was meant for, and could both pay for it.

## Reporting a problem

A security problem (anything that could cost someone funds): report it privately through this
repository's "Security" tab ("Report a vulnerability"), not in a public issue, so it can be fixed
before it is used (see `SECURITY.md`). Everything else (bugs, questions, ideas): open an issue. See `CONTRIBUTING.md`. Testnet reports are
welcome; include the steps, the network and, if you have them, the lock ids and transactions.

## Licence

MIT, see `LICENSE`. `src/iceroot/wasm/` is the IceRoot SDK core from `iceroot-network/sdk-go`
(Apache-2.0, see `NOTICE-sdk` and `SOURCE` there). "IceRoot" and "ROOT" are trademarks of their
owner, used here only to name the network and its unit; this project is not affiliated with or
endorsed by the IceRoot team.
