import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { LedgerDirection } from '../../domain/wallet/wallet-ledger-entry';
import { WalletEntity, WalletLedgerEntryEntity } from './entities';
import ormConfig from './mikro-orm.config';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import { CreateWalletUseCase, GetWalletUseCase } from '../../application/wallet-use-cases';
import { FailureCode } from '../../domain/failure-code';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';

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
});
