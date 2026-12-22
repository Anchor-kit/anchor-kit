# KYC field mapping example (one deposit asset)

This worked example maps one asset's required KYC fields from configuration to the
SEP-12 customer status response and to the fields an interactive deposit page should
collect. It uses the same shape as the SEP-12 endpoint fixture in
[`tests/runtime/sep12-customer-endpoints.test.ts`](../tests/runtime/sep12-customer-endpoints.test.ts)
and the deposit gate in [`src/utils/kyc-deposit-gate.ts`](../src/utils/kyc-deposit-gate.ts).
All values are synthetic; never copy a real customer's data into an example or a log.

## Configuration

The transaction's asset code selects the required fields configured through
`kycRequired` (see [Customer identity storage](customer-storage.md)):

```ts
kycRequired: {
  USDC: ['first_name', 'email_address', 'invoice_id'],
}
```

`first_name` and `email_address` are supported SEP-9 fields. `invoice_id` is a
configured custom field for this asset, so it is collected and reported the same
way but is not a SEP-9 field.

## Field mapping

| Configured field | SEP-12 `fields` / `provided_fields` key | Interactive deposit page input | Notes                                        |
| ---------------- | --------------------------------------- | ------------------------------ | -------------------------------------------- |
| `first_name`     | `first_name`                            | First name (text)              | SEP-9 field                                  |
| `email_address`  | `email_address`                         | Email address (email)          | SEP-9 field; mirrored to the customer record |
| `invoice_id`     | `invoice_id`                            | Invoice ID (text)              | Custom field for USDC deposits               |

The page should render one input per field the status response lists, using the
field name as the submitted key. It must not invent extra required fields, and it
must not display submitted values back from the status response: the response
reports field status without returning identity values.

## State before submission

Synthetic account: `GEXAMPLESYNTHETICACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`
(a placeholder, not a real account), with a USDC deposit transaction
`tx-example-1`. Before anything is submitted,
`GET /customer?transaction_id=tx-example-1&type=sep24` returns:

```json
{
  "status": "NEEDS_INFO",
  "fields": {
    "first_name": { "type": "string" },
    "email_address": { "type": "string" },
    "invoice_id": { "type": "string" }
  }
}
```

At this point every requirement is `missing`, so
`evaluateKycDepositGate(['missing', 'missing', 'missing'])` returns
`{ allowed: false, decision: 'missing' }` and the deposit is not payment-ready.
The interactive page shows the three inputs from the mapping table above.

A partial submission (only `first_name`) still returns `NEEDS_INFO`, listing only
the remaining `email_address` and `invoice_id` fields, and the verification
provider is not called yet.

## Submission and mock decision

Submitting the remaining fields with
`PUT /customer` (`transaction_id=tx-example-1`, `type=sep24`,
`email_address=ada@example.test`, `invoice_id=invoice-123`) completes the set, so
the complete submission is sent to the configured `kycVerificationProvider`. In
the fixture the mock provider returns an `approved` decision. The response is:

```json
{
  "status": "ACCEPTED",
  "provided_fields": {
    "first_name": { "type": "string", "status": "ACCEPTED" },
    "email_address": { "type": "string", "status": "ACCEPTED" },
    "invoice_id": { "type": "string", "status": "ACCEPTED" }
  }
}
```

Note that `ada@example.test` does not appear in the response. A follow-up
`GET /customer` with the returned customer `id` reports `status: "ACCEPTED"`.
With every requirement `approved`,
`evaluateKycDepositGate(['approved', 'approved', 'approved'])` returns
`{ allowed: true }`.

Without a verification provider, a complete submission stays in `PROCESSING`
instead of `ACCEPTED`; the field mapping above is unchanged.

## Related fixtures and boundaries

- Field resolution and status behaviour:
  [`tests/runtime/sep12-customer-endpoints.test.ts`](../tests/runtime/sep12-customer-endpoints.test.ts)
  covers missing fields, partial submission, provider status, and PII redaction.
- Deposit gate decisions:
  [`tests/utils/kyc-deposit-gate.test.ts`](../tests/utils/kyc-deposit-gate.test.ts)
  covers `missing` / `pending` / `rejected` blocking and `approved` / `exempt`
  allowing.
- Interactive completion is not yet an idempotent endpoint; see
  [Interactive completion status](interactive-completion-status.md) before wiring
  a page to submit twice.
- What is stored, and what must never be logged or exported, is covered in
  [Customer data deletion boundaries](customer-data-deletion-boundaries.md).

Focused verification:

```bash
bun test tests/runtime/sep12-customer-endpoints.test.ts
bun test tests/utils/kyc-deposit-gate.test.ts
```
