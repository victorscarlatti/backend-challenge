# Architecture and implementation notes

## Scope and status

The required wagering flow is implemented with NestJS on Bun, PostgreSQL, MikroORM, and LocalStack SQS. Authentication is intentionally omitted: the challenge states it is optional and carries no score. Before external deployment, add an OIDC-backed provider identity guard at the HTTP boundary; health and internal queue traffic should remain separately scoped.

## Boundaries

- `src/domain`: `Money`, wallets, immutable ledger entries, wager transactions/rules, Inbox/Outbox state, and integration events. No NestJS or MikroORM imports.
- `src/application`: transaction, wallet, query, and reconciliation use cases.
- `src/infrastructure/persistence`: MikroORM entities/mappers and reversible PostgreSQL migrations. Monetary values are decimal strings in `NUMERIC(19,2)` with separate `CHAR(3)` currencies.
- `src/infrastructure/messaging`: SQS request consumer, outbox publisher, and pending-reference retry worker.
- `src/infrastructure/observability`: process-local Prometheus metrics.
- `src/interfaces/http`: controllers and HTTP status mapping.

## Financial consistency and concurrency

`SubmitWagerTransactionUseCase` computes SHA-256 over recursively key-sorted JSON for `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, and `money`. `Idempotency-Key` is stored exactly as received and is not included in the hash.

The use case first checks for a stored idempotency key and validates the wallet identity, then locks that wallet row with `SELECT ... FOR UPDATE` **before inserting** the wager row. The insert's immediate wallet foreign key takes a PostgreSQL key-share lock; inserting first and upgrading to `FOR UPDATE` caused a real deadlock with three concurrent independent Bun processes. Acquiring the wallet lock first avoids that lock-upgrade cycle. The transaction then inserts/deduplicates the wager, resolves references, applies `WagerRules`, conditionally updates the wallet with its previous version, and persists the ledger, final transaction state, and outbox events atomically.

The lock is scoped to one wallet, so unrelated wallets can progress concurrently. The final wallet update includes `WHERE id = ? AND version = ?` as a second safety check. Idempotent terminal replays return the original `balance_after`; payload reuse with a different hash is a conflict.

Ledger entries are immutable both in the domain and in PostgreSQL (UPDATE/DELETE trigger). Reconciliation reads wallet and ordered ledger rows in a single SQL statement snapshot, checks entry continuity and the final balance, and reports mismatches without modifying financial state.

## Out-of-order references

Transactions waiting for a reference are selected by `next_reference_attempt_at` using `FOR UPDATE SKIP LOCKED`. Each retry locks only the associated wallet, then applies the same `WagerRules` used by HTTP submission. Wallet, transaction, ledger, and resulting outbox events commit in one SQL transaction.

Default policy: five background retry attempts, 24-hour TTL, exponential delay starting at one second and capped at five minutes. These values and polling/batch sizes are configurable through `.env.example` variables. Exhaustion or TTL expiry becomes `REJECTED` with `REFERENCE_NOT_FOUND` and a rejection event. The retry-attempt count is persisted, so a process restart does not reset policy state.

## SQS, Inbox, and Outbox

Commands and events use separate FIFO queues:

- Request consumer: `wager-requests.fifo`; malformed/permanently invalid messages are forwarded to `wager-requests-dlq.fifo`.
- Outbox publisher: `wager-transactions.fifo`.

The request consumer uses the same submission use case as HTTP. Inbox identity `(consumer_name, message_id)` and payload hash are inserted in the same SQL transaction as the wager; `processed_at` is set before commit, and SQS is acknowledged only after commit. Redelivery after a commit-before-ack crash has no second financial effect. Transient errors are not acknowledged and can be redelivered; permanent payload errors go to the DLQ.

The Compose app uses explicit internal LocalStack URLs for these queues. When running on the host, omit the queue URL overrides and the workers resolve URLs by queue name using `GetQueueUrl`.

Integration events are inserted into the outbox in the financial transaction. The publisher claims due rows in `occurred_at` order with `FOR UPDATE SKIP LOCKED`, sends them with aggregate ID as `MessageGroupId` and outbox ID as `MessageDeduplicationId`, and sets `published_at` only after SQS confirms. Failures persist exponential retry state. PostgreSQL and SQS cannot share an atomic commit: a crash after SQS accepts a message but before `published_at` commits may cause redelivery, so downstream consumers must also be idempotent.

Outbox aggregate relations are separate nullable wallet and wager-transaction FKs, with a check requiring exactly one valid relation. Transaction events therefore do not depend on a wallet aggregate FK.

## HTTP surface

- `POST /wallets` creates a wallet and, for a positive opening balance, persists the OPENING transaction and CREDIT ledger entry atomically.
- `GET /wallets/:id`; `GET /wallets/:id/ledger?cursor=...&limit=50` uses a stable opaque keyset cursor.
- `POST /wallets/:id/reconciliation` reports stored/calculated balance, difference, consistency, and checked ledger count.
- `POST /wagering/transactions`; missing idempotency header is 400, invalid request 400, conflict 409, business rejection 422, pending reference 202, processed 200, and database outage 503.
- `GET /wagering/transactions/:id` and `GET /providers/:providerId/wagering/transactions/:externalTransactionId`.
- `GET /health/live` and `/health/ready` are unauthenticated. Readiness probes PostgreSQL and SQS.
- `GET /metrics` exposes Prometheus text format.

## Observability

Logs are JSON and include available identifiers without recording monetary payloads. Metrics include transaction outcomes, idempotency and Inbox duplicates, retries by worker, DLQ deliveries, lock conflicts, outbox lag/publish latency, processing latency, and reconciliation outcomes.

Metrics are intentionally process-local and reset on restart; use a Prometheus scraper to collect them. No metrics backend or dashboard is bundled.

## Verification

The integration suites are gated to keep default unit tests fast:

```powershell
bun run build
bun run typecheck
bun test
$env:RUN_POSTGRES_INTEGRATION = "1"
$env:RUN_SQS_INTEGRATION = "1"
$env:SQS_ENDPOINT = "http://localhost:4566"
bun test
```

Real PostgreSQL/LocalStack tests cover wallet locking, the 100.00/two 80.00 race, fifty same-key deliveries, three independent Bun processes against one wallet, parallel distinct wallets, migrations/constraints, Inbox redelivery, DLQ routing, outbox publisher contention/retry/recovery, pending references arriving later and exhausting retries, ledger pagination, provider lookup, and reconciliation. The three-process test starts the production submission use case in three separate Bun processes with independent MikroORM connections; it does not boot three full Nest HTTP servers.
