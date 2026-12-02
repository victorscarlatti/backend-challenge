# Project rules
- Stack: Bun, TypeScript strict, NestJS, PostgreSQL, MikroORM, AWS SQS (LocalStack), Docker Compose.
- NEVER use number/float for money. Use the immutable Money class (decimal string, scale 2).
- Domain classes: private constructor + static factories (create, rehydrate). Domain must not import NestJS or ORM.
- Ledger entries are immutable (no update/delete), enforced by DB trigger/constraints.
- Idempotency is persistent in PostgreSQL, never in memory.
- Never publish events before commit. Use transactional outbox.
- Wallet concurrency: per-wallet lock (SELECT ... FOR UPDATE), no global lock.
- Integration tests use real PostgreSQL and LocalStack via containers, no mocks for them.
- Small commits. After each change, explain the decision in 3 lines so I can document it.