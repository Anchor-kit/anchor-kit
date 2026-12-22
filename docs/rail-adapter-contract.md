# Rail adapter contract

Run the shared fixture without provider credentials:

```sh
bun test tests/runtime/payment-rail-adapter-contract.test.ts
```

In a host test, import `checkRailAdapterContract` from
`tests/fixtures/rail-adapter-contract.ts` and pass a factory that injects the
provided `RailFixtureTransport` into the adapter. Set the adapter's provider to
`fixture` for this transport. The fixture checks replay, references, amounts,
currency and unsupported capabilities. See the runtime test for an example.
