import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { CreateWalletUseCase } from '../../application/wallet-use-cases';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import ormConfig from '../persistence/mikro-orm.config';
import { PendingReferenceRetryWorker } from './pending-reference-retry-worker';
import type { ReferenceRetryPolicy } from '../../application/reference-retry-policy';

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1';
const integrationTest = enabled ? test : test.skip;

describe('PendingReferenceRetryWorker with PostgreSQL', () => {
  let orm: MikroORM | undefined;

  beforeAll(async () => {
    if (enabled) {
      orm = await MikroORM.init(ormConfig);
      await orm.getMigrator().up();
    }
  });

  afterAll(async () => {
    await orm?.close(true);
  });

  integrationTest('processes a reference that arrives after its dependent transaction', async () => {
    const database = requireOrm(orm);
    const playerId = randomUUID();
    const walletResult = await new CreateWalletUseCase(database.em).execute({
      playerId,
      initialBalance: { amount: '100.00', currency: 'USD' },
    });
    if ('type' in walletResult) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }

    const submit = new SubmitWagerTransactionUseCase(database.em.fork());
    const betExternalId = `late-bet-${randomUUID()}`;
    const pending = await submit.execute(`refund:${randomUUID()}`, {
      providerId: 'reference-retry-test',
      externalTransactionId: `refund-${randomUUID()}`,
      playerId,
      walletId: walletResult.id,
      roundId: 'late-reference-round',
      gameId: 'integration-game',
      kind: 'REFUND',
      money: { amount: '10.00', currency: 'USD' },
      referenceExternalTransactionId: betExternalId,
    });
    expect('status' in pending && pending.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);

    const bet = await submit.execute(`bet:${randomUUID()}`, {
      providerId: 'reference-retry-test',
      externalTransactionId: betExternalId,
      playerId,
      walletId: walletResult.id,
      roundId: 'late-reference-round',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '10.00', currency: 'USD' },
    });
    expect('status' in bet && bet.status).toBe(WagerTransactionStatus.PROCESSED);

    const worker = new PendingReferenceRetryWorker(database.em.fork(), policy());
    expect(await worker.retryPendingBatch()).toBeGreaterThanOrEqual(1);

    const updated = await database.em.getConnection().execute(
      'SELECT status, reference_attempts FROM wager_transactions WHERE id = ?',
      ['transactionId' in pending ? pending.transactionId : ''],
    ) as Array<{ status: string; reference_attempts: number }>;
    expect(updated[0]?.status).toBe(WagerTransactionStatus.PROCESSED);
    expect(updated[0]?.reference_attempts).toBe(0);
  });

  integrationTest('rejects a missing reference after the configured attempts are exhausted', async () => {
    const database = requireOrm(orm);
    const playerId = randomUUID();
    const walletResult = await new CreateWalletUseCase(database.em).execute({
      playerId,
      initialBalance: { amount: '20.00', currency: 'USD' },
    });
    if ('type' in walletResult) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    const pending = await new SubmitWagerTransactionUseCase(database.em.fork()).execute(
      `refund:${randomUUID()}`,
      {
        providerId: 'reference-retry-test',
        externalTransactionId: `refund-${randomUUID()}`,
        playerId,
        walletId: walletResult.id,
        roundId: 'missing-reference-round',
        gameId: 'integration-game',
        kind: 'REFUND',
        money: { amount: '5.00', currency: 'USD' },
        referenceExternalTransactionId: `missing-bet-${randomUUID()}`,
      },
    );
    if (!('transactionId' in pending)) {
      throw new Error('Pending reference submission returned an unexpected result');
    }
    expect(pending.status).toBe(WagerTransactionStatus.PENDING_REFERENCE);

    const worker = new PendingReferenceRetryWorker(database.em.fork(), policy({
      maxAttempts: 1,
      baseDelayMs: 1,
      maxDelayMs: 1,
    }));
    await worker.retryPendingBatch();

    const rows = await database.em.getConnection().execute(
      'SELECT status, failure_code, reference_attempts FROM wager_transactions WHERE id = ?',
      [pending.transactionId],
    ) as Array<{ status: string; failure_code: string; reference_attempts: number }>;
    expect(rows[0]?.status).toBe(WagerTransactionStatus.REJECTED);
    expect(rows[0]?.failure_code).toBe('REFERENCE_NOT_FOUND');
    expect(rows[0]?.reference_attempts).toBe(1);
  });

  integrationTest('claims a pending reference once across concurrent workers', async () => {
    const database = requireOrm(orm);
    const playerId = randomUUID();
    const walletResult = await new CreateWalletUseCase(database.em).execute({
      playerId,
      initialBalance: { amount: '20.00', currency: 'USD' },
    });
    if ('type' in walletResult) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    const pending = await new SubmitWagerTransactionUseCase(database.em.fork()).execute(
      `refund:${randomUUID()}`,
      {
        providerId: 'reference-retry-test',
        externalTransactionId: `refund-${randomUUID()}`,
        playerId,
        walletId: walletResult.id,
        roundId: 'concurrent-reference-round',
        gameId: 'integration-game',
        kind: 'REFUND',
        money: { amount: '5.00', currency: 'USD' },
        referenceExternalTransactionId: `missing-bet-${randomUUID()}`,
      },
    );
    if (!('transactionId' in pending)) {
      throw new Error('Pending reference submission returned an unexpected result');
    }

    const first = new PendingReferenceRetryWorker(database.em.fork(), policy({ batchSize: 100 }));
    const second = new PendingReferenceRetryWorker(database.em.fork(), policy({ batchSize: 100 }));
    await Promise.all([first.retryPendingBatch(), second.retryPendingBatch()]);

    const rows = await database.em.getConnection().execute(
      'SELECT reference_attempts FROM wager_transactions WHERE id = ?',
      [pending.transactionId],
    ) as Array<{ reference_attempts: number }>;
    expect(rows[0]?.reference_attempts).toBe(1);
  });
});

function requireOrm(orm: MikroORM | undefined): MikroORM {
  if (!orm) {
    throw new Error('PostgreSQL integration test requires RUN_POSTGRES_INTEGRATION=1');
  }
  return orm;
}

function policy(overrides: Partial<ReferenceRetryPolicy> = {}): ReferenceRetryPolicy {
  return {
    maxAttempts: 5,
    ttlMs: 24 * 60 * 60 * 1_000,
    baseDelayMs: 1_000,
    maxDelayMs: 5 * 60 * 1_000,
    batchSize: 10,
    pollIntervalMs: 1_000,
    ...overrides,
  };
}
