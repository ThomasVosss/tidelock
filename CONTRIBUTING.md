# Contributing

Thanks for helping. Tidelock moves people's money, so every change is reviewed with that in mind.

## Reporting

- **Security problems** (anything that could cost someone funds): report them privately through the
  "Security" tab, "Report a vulnerability". Please don't open a public issue or pull request for them.
- **Bugs, questions and ideas**: open an issue. Include the steps, the network, and, if you have
  them, the lock ids and transactions.

## Pull requests

- Keep each pull request small and about one thing.
- Run `npm test` before you open it. A change to the escrow, the protocol checks or the resolver's
  locking logic needs a test that fails without it.
- Explain what the change protects against or fixes, not only what it does.
- Every pull request is read in full before it is merged, however small. Changes to
  `contracts/`, `src/protocol.mjs`, `src/client/` and `src/resolver/` get an extra adversarial
  review, and may take a while.
- Generated or bulk changes without a clear reason are closed.

## What is out of scope

- Fees, owner roles, upgrade keys or any way for one party to move or freeze users' funds.
- Hosted services that users would have to trust. The app stays a static page; the board stays on
  public relays anyone can run.
