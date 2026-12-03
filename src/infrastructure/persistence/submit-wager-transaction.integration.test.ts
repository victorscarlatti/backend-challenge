import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { MikroORM } from '@mikro-orm/postgresql';
import { LedgerDirection } from '../../domain/wallet/wallet-ledger-entry';
import { WalletEntity, WalletLedgerEntryEntity, WagerTransactionEntity } from './entities';
import ormConfig from './mikro-orm.config';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import {
  CreateWalletUseCase,
  GetWalletLedgerUseCase,
  GetWalletUseCase,
  GetWagerTransactionByProviderUseCase,
  ReconcileWalletUseCase,
} from '../../application/wallet-use-cases';
import { FailureCode } from '../../domain/failure-code';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { MetricsService } from '../observability/metrics.service';

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1';
const postgresTest = enabled ? test : test.skip;

describe('SubmitWagerTransactionUseCase with PostgreSQL', () => {
  let orm: MikroORM | undefined;

  beforeAll(async () => {
    if (!enabled) {
      return;
    }
    orm = await MikroORM.init(ormConfig);
    await orm.getMigrator().up();
  });

  afterAll(async () => {
    await orm?.close(true);
  });

  postgresTest(
    'serializes concurrent bets against one wallet and persists one debit',
    async () => {
      if (!orm) {
        throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
      }

      const createWallet = new CreateWalletUseCase(orm.em);
      const submit = new SubmitWagerTransactionUseCase(orm.em);
      const verificationEm = orm.em.fork();
      const getWallet = new GetWalletUseCase(verificationEm);
      const playerId = randomUUID();
      const walletResult = await createWallet.execute({
        playerId,
        initialBalance: { amount: '100.00', currency: 'USD' },
      });
      if ('type' in walletResult) {
        throw new Error('A new test wallet unexpectedly conflicted');
      }

      const makeBody = (externalTransactionId: string) => ({
        providerId: 'integration-test',
        externalTransactionId,
        playerId,
        walletId: walletResult.id,
        roundId: 'concurrent-round',
        gameId: 'integration-game',
        kind: 'BET',
        money: { amount: '80.00', currency: 'USD' },
      });

      const results = await Promise.all([
        submit.execute(`integration:${randomUUID()}`, makeBody(`bet-${randomUUID()}`)),
        submit.execute(`integration:${randomUUID()}`, makeBody(`bet-${randomUUID()}`)),
      ]);

      const processed = results.filter(
        (result) => !('type' in result) && result.status === WagerTransactionStatus.PROCESSED,
      );
      const rejected = results.filter(
        (result) => !('type' in result) && result.status === WagerTransactionStatus.REJECTED,
      );
      expect(processed).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0] && !('type' in rejected[0]) ? rejected[0].failureCode : undefined)
        .toBe(FailureCode.INSUFFICIENT_FUNDS);

      verificationEm.clear();
      const wallet = await getWallet.execute(walletResult.id);
      expect(wallet?.balance.toJSON()).toEqual({ amount: '20.00', currency: 'USD' });
      const debitEntries = await verificationEm.count(WalletLedgerEntryEntity, {
        wallet: walletResult.id,
        direction: LedgerDirection.DEBIT,
      });
      expect(debitEntries).toBe(1);
      const storedWallet = await verificationEm.findOne(WalletEntity, { id: walletResult.id });
      expect(storedWallet?.balanceAmount).toBe('20.00');
    },
  );

  postgresTest(
    'replays the original processing balance and rejects a different payload for the same key',
    async () => {
      if (!orm) {
        throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
      }

      const createWallet = new CreateWalletUseCase(orm.em);
      const submit = new SubmitWagerTransactionUseCase(orm.em);
      const walletResult = await createWallet.execute({
        playerId: randomUUID(),
        initialBalance: { amount: '100.00', currency: 'USD' },
      });
      if ('type' in walletResult) {
        throw new Error('A new test wallet unexpectedly conflicted');
      }

      const key = `provider-independent-idempotency-key:${randomUUID()}`;
      const originalBody = {
        providerId: 'integration-test',
        externalTransactionId: `original-${randomUUID()}`,
        playerId: walletResult.playerId,
        walletId: walletResult.id,
        roundId: 'replay-round',
        gameId: 'integration-game',
        kind: 'BET',
        money: { amount: '10.00', currency: 'USD' },
      };
      const first = await submit.execute(key, originalBody);
      const replay = await submit.execute(key, originalBody);
      expect('type' in first).toBe(false);
      expect('type' in replay).toBe(false);
      if ('type' in first || 'type' in replay) {
        throw new Error('Expected the original transaction and its replay to return results');
      }
      expect(first.idempotentReplay).toBe(false);
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.transactionId).toBe(first.transactionId);
      expect(replay.balance).toEqual({ amount: '90.00', currency: 'USD' });

      const laterTransaction = await submit.execute(`later:${randomUUID()}`, {
        ...originalBody,
        externalTransactionId: `later-${randomUUID()}`,
        kind: 'WIN',
        money: { amount: '5.00', currency: 'USD' },
      });
      expect(!('type' in laterTransaction) ? laterTransaction.balance : undefined)
        .toEqual({ amount: '95.00', currency: 'USD' });

      const replayAfterBalanceChange = await submit.execute(key, originalBody);
      expect(!('type' in replayAfterBalanceChange) ? replayAfterBalanceChange.balance : undefined)
        .toEqual({ amount: '90.00', currency: 'USD' });
      const conflict = await submit.execute(key, {
        ...originalBody,
        money: { amount: '11.00', currency: 'USD' },
      });
      expect(conflict).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
    },
  );

  postgresTest(
    'paginates the ledger, looks up by provider identity, and reconciles the wallet',
    async () => {
      if (!orm) {
        throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
      }

      const em = orm.em.fork();
      const walletResult = await new CreateWalletUseCase(em).execute({
        playerId: randomUUID(),
        initialBalance: { amount: '10.00', currency: 'USD' },
      });
      if ('type' in walletResult) {
        throw new Error('A new test wallet unexpectedly conflicted');
      }
      const submit = new SubmitWagerTransactionUseCase(em.fork());
      const externalTransactionId = `lookup-${randomUUID()}`;
      const wager = await submit.execute(`lookup:${randomUUID()}`, {
        providerId: 'ledger-integration-provider',
        externalTransactionId,
        playerId: walletResult.playerId,
        walletId: walletResult.id,
        roundId: 'ledger-round',
        gameId: 'integration-game',
        kind: 'BET',
        money: { amount: '2.00', currency: 'USD' },
      });
      await submit.execute(`win:${randomUUID()}`, {
        providerId: 'ledger-integration-provider',
        externalTransactionId: `win-${randomUUID()}`,
        playerId: walletResult.playerId,
        walletId: walletResult.id,
        roundId: 'ledger-round',
        gameId: 'integration-game',
        kind: 'WIN',
        money: { amount: '4.00', currency: 'USD' },
      });
      if ('type' in wager) {
        throw new Error('Wager submission returned an unexpected conflict');
      }

      const ledger = new GetWalletLedgerUseCase(em.fork());
      const collectedIds: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await ledger.execute(walletResult.id, cursor, 1);
        if (!page) {
          throw new Error('The created wallet could not be loaded');
        }
        collectedIds.push(...page.entries.map((entry) => entry.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(collectedIds).toHaveLength(3);
      expect(new Set(collectedIds).size).toBe(3);

      const byProvider = await new GetWagerTransactionByProviderUseCase(em.fork())
        .execute('ledger-integration-provider', externalTransactionId);
      expect(byProvider?.transaction.id).toBe(wager.transactionId);
      expect(byProvider?.balanceAfter).toEqual({ amount: '8.00', currency: 'USD' });

      const reconciliation = await new ReconcileWalletUseCase(em.fork()).execute(walletResult.id);
      expect(reconciliation).toMatchObject({
        storedBalance: { amount: '12.00', currency: 'USD' },
        calculatedBalance: { amount: '12.00', currency: 'USD' },
        difference: { amount: '0.00', currency: 'USD' },
        consistent: true,
        checkedEntries: 3,
      });
    },
  );

  postgresTest('deduplicates fifty concurrent deliveries to one financial effect', async () => {
    if (!orm) {
      throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
    }
    const wallet = await new CreateWalletUseCase(orm.em.fork()).execute({
      playerId: randomUUID(),
      initialBalance: { amount: '100.00', currency: 'USD' },
    });
    if ('type' in wallet) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    const idempotencyKey = `fifty-deliveries:${randomUUID()}`;
    const externalTransactionId = `fifty-bet-${randomUUID()}`;
    const body = {
      providerId: 'concurrent-integration',
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'fifty-delivery-round',
      gameId: 'integration-game',
      kind: 'BET',
      money: { amount: '10.00', currency: 'USD' },
    };
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        new SubmitWagerTransactionUseCase(orm.em.fork()).execute(idempotencyKey, body)),
    );
    expect(results.every((result) =>
      !('type' in result) && result.status === WagerTransactionStatus.PROCESSED,
    )).toBe(true);
    expect(results.filter((result) =>
      !('type' in result) && !result.idempotentReplay,
    )).toHaveLength(1);

    const verificationEm = orm.em.fork();
    const debitCount = await verificationEm.count(WalletLedgerEntryEntity, {
      wallet: wallet.id,
      direction: LedgerDirection.DEBIT,
    });
    const transactionCount = await verificationEm.count(WagerTransactionEntity, {
      idempotencyKey,
    });
    const storedWallet = await verificationEm.findOne(WalletEntity, { id: wallet.id });
    expect(debitCount).toBe(1);
    expect(transactionCount).toBe(1);
    expect(storedWallet?.balanceAmount).toBe('90.00');
  });

  postgresTest('processes separate wallets through three independent ORM instances in parallel', async () => {
    if (!orm) {
      throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
    }
    const fixtures = await Promise.all(Array.from({ length: 3 }, async () => {
      const wallet = await new CreateWalletUseCase(orm.em.fork()).execute({
        playerId: randomUUID(),
        initialBalance: { amount: '25.00', currency: 'USD' },
      });
      if ('type' in wallet) {
        throw new Error('A new test wallet unexpectedly conflicted');
      }
      return wallet;
    }));

    const outcomes = await Promise.all(fixtures.map((wallet, index) =>
      new SubmitWagerTransactionUseCase(orm.em.fork()).execute(
        `separate-wallet:${randomUUID()}`,
        {
          providerId: 'parallel-wallet-integration',
          externalTransactionId: `instance-${index}-${randomUUID()}`,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: 'parallel-wallet-round',
          gameId: 'integration-game',
          kind: 'BET',
          money: { amount: '5.00', currency: 'USD' },
        },
      ),
    ));
    expect(outcomes.every((outcome) =>
      !('type' in outcome) && outcome.status === WagerTransactionStatus.PROCESSED,
    )).toBe(true);

    const verificationEm = orm.em.fork();
    for (const wallet of fixtures) {
      const stored = await verificationEm.findOne(WalletEntity, { id: wallet.id });
      const debits = await verificationEm.count(WalletLedgerEntryEntity, {
        wallet: wallet.id,
        direction: LedgerDirection.DEBIT,
      });
      expect(stored?.balanceAmount).toBe('20.00');
      expect(debits).toBe(1);
    }
  });

  postgresTest('serializes wagers from three concurrent Bun processes', async () => {
    if (!orm) {
      throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
    }
    const wallet = await new CreateWalletUseCase(orm.em.fork()).execute({
      playerId: randomUUID(),
      initialBalance: { amount: '15.00', currency: 'USD' },
    });
    if ('type' in wallet) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }

    const childRequests = Array.from({ length: 3 }, (_, index) => ({
      idempotencyKey: `process-${index}:${randomUUID()}`,
      body: {
        providerId: 'multi-process-integration',
        externalTransactionId: `process-bet-${index}-${randomUUID()}`,
        playerId: wallet.playerId,
        walletId: wallet.id,
        roundId: 'multi-process-round',
        gameId: 'integration-game',
        kind: 'BET',
        money: { amount: '5.00', currency: 'USD' },
      },
    }));
    const outcomes = await Promise.all(childRequests.map(runWagerProcess));
    expect(outcomes.every((outcome) =>
      outcome.status === WagerTransactionStatus.PROCESSED,
    )).toBe(true);

    const verificationEm = orm.em.fork();
    const stored = await verificationEm.findOne(WalletEntity, { id: wallet.id });
    const debits = await verificationEm.count(WalletLedgerEntryEntity, {
      wallet: wallet.id,
      direction: LedgerDirection.DEBIT,
    });
    expect(stored?.balanceAmount).toBe('0.00');
    expect(debits).toBe(3);
  });

  postgresTest('reconciliation reports mismatches without changing the stored wallet balance', async () => {
    if (!orm) {
      throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
    }
    const wallet = await new CreateWalletUseCase(orm.em.fork()).execute({
      playerId: randomUUID(),
      initialBalance: { amount: '10.00', currency: 'USD' },
    });

    if ('type' in wallet) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    await orm.em.getConnection().execute(
      'UPDATE wallets SET balance = ? WHERE id = ?',
      ['11.00', wallet.id],
    );

    const metrics = new MetricsService();
    const result = await new ReconcileWalletUseCase(orm.em.fork(), metrics).execute(wallet.id);
    expect(result).toMatchObject({
      storedBalance: { amount: '11.00', currency: 'USD' },
      calculatedBalance: { amount: '10.00', currency: 'USD' },
      difference: { amount: '-1.00', currency: 'USD' },
      consistent: false,
      checkedEntries: 1,
    });
    const stored = await orm.em.fork().findOne(WalletEntity, { id: wallet.id });
    expect(stored?.balanceAmount).toBe('11.00');
    expect(metrics.renderPrometheus()).toContain(
      'wallet_reconciliations_total{result="inconsistent"} 1',
    );
  });

  postgresTest('database rejects negative balances, duplicate wallets, and ledger mutation', async () => {
    if (!orm) {
      throw new Error('PostgreSQL integration test was enabled without initializing MikroORM');
    }
    const playerId = randomUUID();
    const wallet = await new CreateWalletUseCase(orm.em.fork()).execute({
      playerId,
      initialBalance: { amount: '10.00', currency: 'USD' },
    });
    if ('type' in wallet) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    const duplicate = await new CreateWalletUseCase(orm.em.fork()).execute({
      playerId,
      initialBalance: { amount: '0.00', currency: 'USD' },
    });
    expect(duplicate).toEqual({ type: 'DUPLICATE_WALLET' });

    const connection = orm.em.getConnection();
    await expect(connection.execute(
      'UPDATE wallets SET balance = ? WHERE id = ?',
      ['-1.00', wallet.id],
    )).rejects.toThrow();
    const ledger = await orm.em.fork().findOne(WalletLedgerEntryEntity, {
      wallet: wallet.id,
    });
    if (!ledger) {
      throw new Error('The initial wallet funding should create an immutable ledger entry');
    }
    await expect(connection.execute(
      'DELETE FROM wallet_ledger_entries WHERE id = ?',
      [ledger.id],
    )).rejects.toThrow();
  });
});

function runWagerProcess(request: {
  idempotencyKey: string;
  body: unknown;
}): Promise<{ status: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['run', 'src/testing/submit-wager-instance.ts', JSON.stringify(request)],
      { cwd: process.cwd(), env: process.env, windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Wager process exited ${code}: ${stderr}`));
        return;
      }
      try {
        const result: unknown = JSON.parse(stdout);
        if (
          typeof result !== 'object'
          || result === null
          || !('status' in result)
          || typeof result.status !== 'string'
        ) {
          throw new Error('Wager process returned an invalid result');
        }
        resolve({ status: result.status });
      } catch (error) {
        reject(error);
      }
    });
  });
}
