# Bun deployment status

The repository does not yet provide the PostgreSQL API and durable-worker Compose example. The example app uses an in-memory queue, so restarting its worker does not demonstrate settlement recovery. The SDK exposes `/health` for liveness and `/ready` for database and background-service readiness; neither probe provides queue persistence or restart recovery. Durable job persistence and worker leasing are separate from the in-memory queue and are covered by [#710](https://github.com/Anchor-kit/anchor-kit/issues/710) and [#724](https://github.com/Anchor-kit/anchor-kit/issues/724). The readiness implementation is covered by [#725](https://github.com/Anchor-kit/anchor-kit/issues/725).

To check the packaged SDK from a clean external TypeScript consumer, run:

```sh
bun install --frozen-lockfile
bun run check:package-consumer
```

Expected result: the command reports that the consumer resolves `createAnchor` and public types through package exports. This check does not start a worker or verify restart recovery.

## Local rehearsal database

`compose.yaml` provides one PostgreSQL 16 service dedicated to the installed SDK
rehearsal. It uses the named volume `anchor-kit-rehearsal-pgdata`, not a host
directory or a shared database. Its Compose healthcheck runs `pg_isready` against
`anchor_kit_rehearsal`, and `--wait` waits for that healthcheck before setup
continues. Starting the stack starts only the database. It creates no Stellar,
Horizon, wallet, KYC, or webhook provider traffic.

Start, migrate, and stop the rehearsal database from the repository root:

```sh
bun run build
bun run db:rehearsal:up
bun run db:rehearsal:migrate
bun run db:rehearsal:down
```

Expected result: `db:rehearsal:up` reports that the database is ready on port
`5433`. `db:rehearsal:migrate` runs the existing installed SDK smoke check against
`postgres://anchor:anchor@127.0.0.1:5433/anchor_kit_rehearsal`. It packs and
installs the SDK, applies the existing code-defined migrations, checks `/health`
and `/ready`, and shuts down. Watchers stay disabled, so no Stellar or provider
traffic is created. `db:rehearsal:down` stops the service and keeps the dedicated
volume. Use `bun run db:rehearsal:reset` to stop the service and delete only that
rehearsal volume.

Set `ANCHOR_REHEARSAL_DB_PORT` to change the host port. Set
`REHEARSAL_DATABASE_URL` to point the migration command at a different disposable
database. Never point these commands at a production database.

For the existing Node and PostgreSQL package smoke test, build the SDK and set `DATABASE_URL` to a disposable PostgreSQL database before running:

```sh
bun run build
bun run smoke:node-postgres
```

Expected result: the script imports the packed SDK, applies migrations, checks `/health`, and shuts down. It does not test a separate Bun worker, readiness, or recovery after restart. Do not use a production database for this check.

### Settlement retry eligibility

A worker can finish a lease as pending with an `eligibleAt` UTC ISO timestamp.
The adapter persists that time and excludes the job from claims until it is due.
Pending jobs without a timestamp remain immediately eligible. The worker chooses
the retry schedule.
