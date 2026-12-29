# Security policy

## Reporting a vulnerability

Report anything that could cost someone funds, or stop a swap from completing or refunding,
**privately**: open this repository's **Security** tab and choose **Report a vulnerability**. Do not
open a public issue for it.

Please include:

- what an attacker can do, and what it costs the victim;
- the steps to reproduce it, the network (IceRoot testnet, Sepolia, or a local chain), and lock ids or
  transaction hashes if you have them;
- a proof of concept or a failing test, if you can (the `test/` folder shows how the existing ones are
  written).

You will get an answer as soon as possible. Once a fix is published, the report is credited in the
release notes, unless you prefer to stay anonymous.

## Scope

In scope:

- the escrow contract in `contracts/`;
- the resolver (`src/resolver/`), the board protocol (`src/board/`, `src/protocol.mjs`) and the
  IceRoot client (`src/iceroot/`, except the SDK core in `src/iceroot/wasm/`, which belongs to the
  IceRoot SDK);
- the web app in `web/`, including how it stores secrets in the browser;
- the deployment files in `deploy/`.

Out of scope: the IceRoot network itself, Ethereum, public relays and gateways, and issues that need
a compromised device or browser extension. Reports about third-party dependencies are welcome if they
affect Tidelock in practice; build-only tools that are not shipped in the app or the resolver are
lower priority.

## Status

Tidelock is a **public testnet beta**. It has been through several rounds of adversarial review and
static analysis, but no paid external audit. There is no bug bounty programme at the moment.
