# Stalled testnet settlement

1. Find the operation in the host's settlement queue. Check its status, lease
   expiry and attempt count using the database clock. Do not copy lease tokens
   or signed envelopes into incident notes.
2. A `processing` job with a future expiry has an active owner. Check that
   worker's health and heartbeat before intervening. A `pending` job or a
   `processing` job with an expired lease can be claimed through
   `claimSettlementJob`; the claim result determines ownership.
3. Resolve the job's payload reference through the host to the deposit. Read its
   persisted Stellar transaction hash. If present, look up that hash on the
   same testnet used for submission. A missing ledger result can mean the
   transaction is still awaiting confirmation.
4. For a confirmed success or failure, follow the corresponding outcome in
   [submission outcomes](stellar-submission-outcomes.md). For an ambiguous result,
   retain the hash and continue lookup. Do not sign a replacement based on a
   single missing result. Escalate persistent stalls using the
   [production checklist](production-checklist.md).

Example: operation `test-op-1` has an expired lease at attempt 2. Claim it
through the adapter, then look up the fake hash
`2222222222222222222222222222222222222222222222222222222222222222` on testnet.
Record the lookup outcome and attempt count. The example hash is synthetic.
