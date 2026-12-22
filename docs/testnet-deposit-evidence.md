# Testnet deposit evidence

Validate a sanitized rehearsal receipt with:

```sh
node scripts/validate-deposit-receipt.mjs fixtures/deposit-receipt.example.json
```

The example contains placeholder values. Replace them with the installed SDK
version, full commit, confirmed testnet hash and ledger, and results of the
balance and replay checks. The validator checks the receipt format, not the chain.

The installed-SDK mock-rail deposit demonstration is not yet available. The current example uses an in-memory queue and does not prove a confirmed Stellar settlement or recovery after a worker restart.

## Package preflight

Run this from the repository root:

```sh
bun install --frozen-lockfile
bun run check:package-consumer
```

Expected result: the clean external TypeScript consumer resolves `createAnchor` and public types from the packed SDK. This is a package check; it does not initiate a deposit or contact testnet.

## Remaining work

The demonstration needs a wallet interoperability check ([#742](https://github.com/Anchor-kit/anchor-kit/issues/742)), an interactive host page ([#745](https://github.com/Anchor-kit/anchor-kit/issues/745)), a mock rail lifecycle ([#721](https://github.com/Anchor-kit/anchor-kit/issues/721)), settlement confirmation ([#756](https://github.com/Anchor-kit/anchor-kit/issues/756)), atomic enqueue ([#757](https://github.com/Anchor-kit/anchor-kit/issues/757)), ambiguous-submission recovery ([#758](https://github.com/Anchor-kit/anchor-kit/issues/758)), a durable-worker deployment ([#736](https://github.com/Anchor-kit/anchor-kit/issues/736)), and a wallet session helper ([#753](https://github.com/Anchor-kit/anchor-kit/issues/753)). Release CI package coverage is tracked in [#694](https://github.com/Anchor-kit/anchor-kit/issues/694).

Once those pieces are available, record the confirmed testnet transaction hash and the recipient's balance before and after settlement. Repeat delivery of the same rail event and restart the worker; verify that the final lookup still shows one settlement. Keep seeds, authentication tokens, customer data, and other credentials out of the recorded evidence.

## Wallet acceptance receipt

Use this receipt for the [wallet acceptance gate](https://github.com/Anchor-kit/anchor-kit/issues/742).
Record public test identifiers only. Omit tokens, secrets and customer fields.

- Wallet name and version
- SDK package version and tarball SHA-256
- Network and endpoints exercised
- Challenge signing result
- Completion notification result
- Final wallet state observed
- Acceptance result and evidence location

## Verify a recipient balance

Capture the balance before the testnet payment, then verify it after the
transaction is confirmed. These commands only read Horizon. Use `XLM -` for
the native asset or supply the asset code and issuer public key.

```sh
bun scripts/verify-testnet-balance.ts capture RECIPIENT USD ISSUER before.json
bun scripts/verify-testnet-balance.ts verify RECIPIENT USD ISSUER evidence.json before.json TX_HASH
```

The verifier checks the payment destination and asset, the transaction ledger,
and the exact balance change. The final evidence contains hashes of the account
identifiers. Store the capture securely and remove it when finished.

Run `bun test tests/runtime/testnet-balance-evidence.test.ts` to check the
recorded response fixtures.
