# Anchor-Kit MVP (Express Integration)

This guide shows the usable MVP integration model where your app owns the HTTP lifecycle and Anchor-Kit only provides route handlers.

## 1) Install

```bash
bun add anchor-kit
```

## 2) Required env vars

```bash
# Core security
SEP10_SIGNING_KEY=replace-me
INTERACTIVE_JWT_SECRET=replace-me
DISTRIBUTION_ACCOUNT_SECRET=replace-me

# Assets
USDC_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5

# DB (preferred)
DATABASE_URL=postgresql://user:password@localhost:5432/anchor_kit

# Optional webhook verification
WEBHOOK_SECRET=replace-me
```

Local dev SQLite alternative:

```bash
DATABASE_URL=file:./anchor-kit.sqlite
```

## 3) Database setup

Anchor-Kit auto-creates MVP tables during `anchor.init()`:

- `auth_challenges`
- `interactive_transactions`
- `idempotency_keys`
- `webhook_events`
- `watcher_tasks`
- `customers`
- `customer_accounts`

PostgreSQL is the preferred production path.

### SQLite concurrency settings

When `database.provider` is `sqlite`, Anchor-Kit tunes each connection for the
overlapping webhook, watcher, and idempotency writes described in
[SQLite concurrency](sqlite-concurrency.md):

- `PRAGMA journal_mode = WAL` for file-backed databases, so readers keep working
  while a single writer commits.
- `PRAGMA busy_timeout = 5000`, so a blocked writer retries instead of failing
  immediately with `SQLITE_BUSY`.

In-memory URLs such as `:memory:` or `file::memory:` keep SQLite's `memory`
journal mode (and still get the busy timeout), so test databases are unaffected.

### Deposit idempotency

Idempotency keys are scoped to the authenticated account. Reusing a key with a different request
body returns `409 idempotency_conflict`. A matching request that is still running returns
`409 idempotency_in_progress` with `Retry-After: 1`; retry after that interval. Completed requests
with the same key and body receive the cached response. The transaction and cached response are
written atomically. If either write fails, the request returns `500`, both writes roll back, and
the reservation is removed so the key can be retried. An incomplete cached response returns
`503 idempotency_response_unavailable` with `Retry-After`.

### Request deadlines

`server.requestTimeout` defaults to 30 seconds. When it expires, the API returns `504` and aborts
the signal supplied to plugin routes and deposit hooks. Extensions should check the signal before
side effects and pass it to I/O that supports cancellation. The SDK checks the signal before its
own database writes. A write already in progress may still commit after the timeout response. A
deposit sent with an `Idempotency-Key` can be retried with the same key and body to retrieve the
stored result; without a key, a concurrent commit may leave a transaction without a response to
that request.

### SEP-10 challenge expiry

The signed XDR time bounds allow a challenge from `minTime` up to, but not including, `maxTime`.
The API treats a challenge as expired at `maxTime`.

### Asset issuers

Native XLM configuration omits `issuer`. Issued assets require a valid Stellar public key issuer.

`min_amount` and `max_amount` accept finite, nonnegative numbers. Integer bounds must be safe JavaScript integers. Decimal bounds must keep the same value when rounded to 15 significant digits. When both bounds are set, `min_amount` must not exceed `max_amount`.

## 4) Express integration

```ts
import express from 'express';
import { createAnchor } from 'anchor-kit';

const app = express();
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  }),
);

const anchor = createAnchor({
  network: { network: 'testnet' },
  server: {
    interactiveDomain: 'https://anchor.example.com',
    corsOrigins: ['https://app.example.test'],
  },
  security: {
    sep10SigningKey: process.env.SEP10_SIGNING_KEY!,
    interactiveJwtSecret: process.env.INTERACTIVE_JWT_SECRET!,
    distributionAccountSecret: process.env.DISTRIBUTION_ACCOUNT_SECRET!,
    webhookSecret: process.env.WEBHOOK_SECRET,
    verifyWebhookSignatures: true,
  },
  assets: {
    assets: [
      {
        code: 'USDC',
        issuer: process.env.USDC_ISSUER!,
        deposits_enabled: true,
      },
    ],
  },
  framework: {
    database: {
      provider: process.env.DATABASE_URL?.startsWith('file:') ? 'sqlite' : 'postgres',
      url: process.env.DATABASE_URL!,
    },
    queue: {
      backend: 'memory',
      concurrency: 5,
    },
    watchers: {
      enabled: true,
      pollIntervalMs: 15000,
      transactionTimeoutMs: 300000,
    },
  },
  webhooks: {
    onEvent: async (event, ctx) => {
      // business-side handling
      console.log('event', event, ctx);
    },
  },
});

await anchor.init();
await anchor.startBackgroundJobs();

app.use('/anchor', anchor.getExpressRouter());

const server = app.listen(3000);

let shutdown: Promise<void> | undefined;
function stopHost() {
  shutdown ??= (async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    } finally {
      await anchor.shutdown();
    }
  })();
  void shutdown.catch((error) => {
    console.error('Shutdown failed', error);
    process.exitCode = 1;
  });
}

process.once('SIGINT', stopHost);
process.once('SIGTERM', stopHost);
```

The host stops accepting requests and waits for the HTTP server to close before shutting down Anchor-Kit. Both signals share one shutdown operation. Anchor-Kit stops its background jobs and releases its database connection during shutdown.

Webhook signature verification depends on the exact raw request body bytes. Configure the JSON parser `verify` hook before mounting `anchor.getExpressRouter()` so Anchor-Kit can compare the incoming `x-anchor-signature` against the unmodified payload.

### Browser requests and CORS

Set `server.corsOrigins` to the exact browser origins allowed to call the API. Include the scheme and port when present, with no path or trailing slash. For example, `https://app.example.test` does not allow `https://admin.example.test` or `http://app.example.test`.

When the router receives an `OPTIONS` request, it responds with `204`. For an allowed `Origin`, it also returns that origin in `Access-Control-Allow-Origin`, allows `GET`, `POST`, and `OPTIONS`, and permits `Content-Type`, `Authorization`, `Idempotency-Key`, `X-Anchor-Signature`, and `X-Webhook-Provider`. Requests with a missing or unlisted origin receive no `Access-Control-Allow-Origin` header. Browsers then prevent page code from reading the response. CORS does not prevent other clients from sending requests.

The router does not enable credentialed browser requests: it does not return `Access-Control-Allow-Credentials`. Use bearer tokens in the `Authorization` header. The host application must let `OPTIONS` reach the Anchor-Kit router and preserve its CORS response headers. If another middleware handles CORS, configure it to use the same origin and header policy.

For example, a browser request with a bearer token triggers a preflight because it uses `Authorization`:

```ts
const response = await fetch('https://anchor.example.com/anchor/info', {
  headers: { Authorization: `Bearer ${token}` },
});
```

## 5) Webhook callback behavior

`webhooks.onEvent(event, ctx)` is called only after:

1. Signature verification (if enabled)
2. Event persistence to `webhook_events`
3. Idempotency check by `event_id`

Your callback receives provider-agnostic payload as `event.payload`.

The `x-webhook-provider` header takes precedence over `provider` in the JSON body. The body value is used when the header is missing or blank, and `generic` is used when neither source has a value. Duplicate webhook responses include the stored event `status` (`pending`, `processed`, or `failed`); first-delivery responses keep their existing shape.

## 6) Background jobs lifecycle

- `await anchor.init()`
  - validates config
  - connects DB
  - runs migrations
  - creates queue/router/webhook processor

- `await anchor.startBackgroundJobs()`
  - starts queue workers
  - starts watchers

- `await anchor.stopBackgroundJobs()`
  - stops watchers
  - stops queue workers

- `await anchor.shutdown()`
  - stops jobs
  - closes DB

## 7) Curl examples

Set base URL:

```bash
BASE=http://localhost:3000/anchor
ACCOUNT=GCFXACTUALACCOUNTTEST123
```

Health:

```bash
curl -s "$BASE/health"
```

Info:

```bash
curl -s "$BASE/info"
```

Challenge:

```bash
CHALLENGE=$(curl -s "$BASE/auth/challenge?account=$ACCOUNT" | jq -r .challenge)
```

Token:

```bash
TOKEN=$(curl -s -X POST "$BASE/auth/token" \
  -H 'content-type: application/json' \
  -d "{\"account\":\"$ACCOUNT\",\"challenge\":\"$SIGNED_CHALLENGE_XDR\"}" | jq -r .token)
```

`$SIGNED_CHALLENGE_XDR` must be the SEP-10 challenge transaction signed by the wallet/account owner.

Create interactive deposit:

```bash
TX=$(curl -s -X POST "$BASE/transactions/deposit/interactive" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'idempotency-key: dep-001' \
  -d '{"asset_code":"USDC","amount":"25.5"}')

TX_ID=$(echo "$TX" | jq -r .id)
```

Get transaction:

```bash
curl -s "$BASE/transactions/$TX_ID" \
  -H "authorization: Bearer $TOKEN"
```

Webhook:

```bash
PAYLOAD='{"id":"evt_123","type":"deposit.completed"}'
SIG=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')

curl -s -X POST "$BASE/webhooks/events" \
  -H 'content-type: application/json' \
  -H "x-anchor-signature: $SIG" \
  -H 'x-webhook-provider: generic' \
  -d "$PAYLOAD"
```

## 8) Notes

- Anchor-Kit does not call `listen()`.
- Mounting routes is a single step: `app.use('/anchor', anchor.getExpressRouter())`.
- JSON error responses are returned by the SDK handlers for framework-friendly behavior.
