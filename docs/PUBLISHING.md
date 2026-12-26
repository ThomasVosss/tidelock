# Publishing the page without operating it

The page is a folder of static files (`web/dist`): HTML, one script, styles, the network settings
and the IceRoot core. It has no server side. Published on IPFS and pointed to by an ENS name that a
multisig controls, it stays online without anyone running it, and no single person can change it.

## 1. Build and check

```sh
npm run compile
node scripts/build-web.mjs web/config/mainnet-ethereum.json
cat web/dist/SHA256SUMS
```

`SHA256SUMS` lets anyone compare a published copy with a build of the source.

## 2. Put it on IPFS

Any pinning service works; the free plans are enough for a page this size (about 3 MB).

- **Pinata or Fleek**: upload the `web/dist` folder (as a folder, not file by file). Note the CID
  they show (it starts with `bafy…`).
- **Your own node** (kubo): `ipfs add -r --cid-version 1 web/dist`, then `ipfs pin add <CID>`.

Ask a few validators or community members to pin the same CID (`ipfs pin add <CID>`): the more
copies, the longer the page stays reachable whatever happens to one of them. The CID depends only
on the files, so everyone pins exactly the same page.

## 3. A multisig that owns the name

On Ethereum, create a Safe at app.safe.global: for example five signers (you and four validators or
community members), three signatures to approve anything. Signers are just wallet addresses; no names
are needed.

## 4. The ENS name

1. Register a name at app.ens.domains (for example `yourname.eth`). A name of five letters or more
   costs a few dollars a year; you can pay several years ahead.
2. In the name's "Records", set the **Content hash** to `ipfs://<CID>`.
3. Transfer the name (owner and manager) to the Safe.

The page is now at `https://yourname.eth.limo`, and in browsers that resolve ENS at `yourname.eth`.

## 5. Publishing an update

1. Build the new version; check `SHA256SUMS`; pin the new CID.
2. In the Safe, propose a transaction on the ENS resolver: `setContenthash` with the new CID (the ENS
   app can prepare it: edit the record while connected with the Safe).
3. The other signers check the CID against their own build of the source, and sign.

## What stays outside anyone's control, and what does not

- The escrow contract: nobody can change it, stop it or take funds from it.
- The page on IPFS: identified by its content; an update is a new CID that the multisig points to.
- The board: any Nostr relay can carry it; the config lists several, and anyone can run one more
  (`node src/relay/server.mjs`).
- Still needed from someone: the IceRoot relays and the Ethereum RPC the page reads (public ones by
  default; any can be swapped in the config), resolvers with inventory, and a few people pinning the
  page and renewing the ENS name.
