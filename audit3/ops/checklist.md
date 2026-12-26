# Resolver hardening checklist for operators

Each item is one thing to check before (and while) running a resolver with real funds. The findings
they come from are in `findings.md`.

## Process and state

- [ ] Exactly one resolver process per key and per state file. Enforce it in the service manager
      (one unit, no manual starts beside it), and never run two hosts on one shared path (O-4).
- [ ] `stateFile` is an absolute path on a local disk, not a relative one: a different working
      directory starts the resolver empty (O-2).
- [ ] Before any restart after a crash, check that `state.json` exists. If only `state.json.bak` or
      `state.json.tmp` is there, put it back before starting (O-2).
- [ ] Never restore the state file from a backup or snapshot while swaps are open. If you must, first
      list the resolver's own locks on both chains (escrow `Locked` events with the resolver as
      sender, IceRoot hash locks from its address in every state) and stop if any is missing from
      the state (O-2, O-3).
- [ ] The disk holding the state and the logs has free space alerts, and the logs rotate (journald or
      logrotate with a size cap). A full disk stops claims (O-10, O-12).
- [ ] Alert when the state file passes 100 MB; prune old finished entries before it nears 500 MB (O-10).
- [ ] Restart policy with a growing delay (for example `RestartSec=10` with a start limit), and an
      alert on every restart.

## IceRoot relays

- [ ] At least two independent IceRoot relays, run by different parties; one of them your own node.
      Not the same relay twice under two spellings (O-9).
- [ ] Put the relay you trust most first in `ice.relays`: until patch 01, claims and refunds are built
      from the first relay only (O-1).
- [ ] Monitor each relay separately (answers, latency, 429s). A relay that hangs or rate limits slows
      every swap (O-6).
- [ ] Know each relay's request limit. At `pollMs` 5 000 the resolver needs about one request per open
      swap per tick per relay: about 25 open swaps reach 300 a minute (O-6).
- [ ] Alert when one tick takes longer than a minute (log time between "tick" saves, or patch 08).

## Fees and gas

- [ ] `ice.maxFee` above the network's real claim fee with a margin, and below a sum you accept to
      lose per transaction; never "0" (O-5, O-13).
- [ ] Watch for `FeeTooHigh` in the logs: when it appears, stop quoting sales at once (set the sell
      side's `maxRoot` to 0 or stop the bot) and raise the ceiling only after checking the schedule
      on more than one relay (O-5).
- [ ] Keep ETH for gas on the resolver's EVM address whatever the markets are: a USDC-only resolver
      has no gas reserve check, and a claim without gas is a loss (O-13).
- [ ] If the resolver's address may be blocked by a token issuer, have a plan to call `claimTo`
      by hand for open swaps; the bot only calls `claim`.

## Board relays

- [ ] Several board relays, at least one you run yourself. Any of them can flood the resolver with
      events or write to its log (O-7, O-11, O-12).
- [ ] Watch the resolver's CPU and heap. Restart (in a quiet moment, with the state checked) when the
      heap keeps growing; drop a relay that floods (O-7, O-11).
- [ ] Do not trust a log line because of its format: board relays can write lines that look like the
      resolver's own (O-12).

## Keys

- [ ] The IceRoot seed and the EVM key are not in a unit file, a shell history or a repository. Use a
      credentials mechanism of the service manager (systemd `LoadCredential=`) or a file with mode
      600 read into the environment by the start script only (O-14).
- [ ] The seed file is outside the repository, or at least git-ignored: `config/resolver-ice.seed`
      (the script's default) is not ignored today (O-14).
- [ ] Hot-wallet balances are only what the resolver needs; refill from cold storage.
- [ ] `risk.api.envKey` and `risk.explorer.envKey` name only API key variables, never `RESOLVER_*`.
      Read every URL in a configuration you did not write yourself (O-8).

## Configuration values

- [ ] `evm.minConfirmations` 12 or more (64 on mainnet is what the page uses).
- [ ] `timing` left at its defaults unless you have recomputed every window; never `safetySeconds` 0.
- [ ] `risk.failClosed` true.
- [ ] `evm.fromBlock` set to the escrow's deployment block, not 0: public RPCs refuse long log ranges,
      and then purchases and lock recovery stop.
- [ ] `ice.network`, `ice.chainId` and `ice.genesisHash` from the same network file; `evm.chainId` and
      `evm.escrow` from the same deployment.
- [ ] Never change `evm.escrow` while swaps are open on the old one: the resolver would read the new
      escrow for them and neither claim nor refund.
- [ ] `quoteTtlSeconds`, `maxUntakenShare`, `maxQuotesPerMinute` and the markets' `maxRoot` kept low at
      first.
