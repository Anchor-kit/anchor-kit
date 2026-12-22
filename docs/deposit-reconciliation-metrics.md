# Deposit reconciliation metrics

Use counts of current deposits to track the reconciliation backlog. These are
proposed host gauges; the SDK does not emit them automatically.

| Gauge                     | Source                                                                        | Example alert                  |
| ------------------------- | ----------------------------------------------------------------------------- | ------------------------------ |
| `deposit_rail_waiting`    | Deposits in `pending_external` awaiting verified rail events                  | More than 20 for 10 minutes    |
| `deposit_stellar_waiting` | Deposits in `pending_stellar` awaiting confirmed hashes                       | More than 10 for 15 minutes    |
| `deposit_review_waiting`  | Host review queue for deposits with `error` or unresolved submission outcomes | Any item older than 30 minutes |

These thresholds are examples. For a synthetic backlog of 4 rail waits, 2
Stellar waits and 1 review item, report the values 4, 2 and 1. Keep account IDs,
references and hashes out of metric labels. Review is a host classification;
`error` alone does not prove that a submission needs manual intervention.

See [submission outcomes](stellar-submission-outcomes.md) for ambiguous results.
