import { EntityManager } from '@mikro-orm/core';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { FailureCode } from '../../domain/failure-code';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/messaging/events';
import { EventContext } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import { WagerRules } from '../../domain/wagering/wager-rules';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/wagering/wager-transaction';
import { LedgerDirection } from '../../domain/wallet/wallet-ledger-entry';
import { Wallet } from '../../domain/wallet/wallet';
import { OptimisticWalletUpdateError } from '../../application/errors';
import {
  REFERENCE_RETRY_POLICY,
  referenceRetryDelay,
} from '../../application/reference-retry-policy';
import type { ReferenceRetryPolicy } from '../../application/reference-retry-policy';
import { OutboxMessageEntity } from '../persistence/entities/outbox-message.entity';
import { WalletEntity } from '../persistence/entities/wallet.entity';
import { WalletLedgerEntryEntity } from '../persistence/entities/wallet-ledger-entry.entity';
import { WagerTransactionEntity } from '../persistence/entities/wager-transaction.entity';
import { MetricsService } from '../observability/metrics.service';

interface PendingReferenceRow {
  id: string;
  wallet_id: string;
  created_at: Date | string;
}

interface WalletRow {
  id: string;
  player_id: string;
  balance: string;
  currency: string;
  version: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

@Injectable()
export class PendingReferenceRetryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PendingReferenceRetryWorker.name);
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
    @Inject(REFERENCE_RETRY_POLICY)
    private readonly policy: ReferenceRetryPolicy,
    @Optional()
    private readonly metrics?: MetricsService,
  ) { }

  onModuleInit(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
  }

  async retryPendingBatch(): Promise<number> {
    return this.entityManager.transactional(async (em) => {
      em.clear();
      const selectedRows = await queryRows<PendingReferenceRow>(
        em,
        `SELECT id, wallet_id, created_at
        FROM wager_transactions
        WHERE status = 'PENDING_REFERENCE'
          AND (next_reference_attempt_at IS NULL OR next_reference_attempt_at <= now())
        ORDER BY wallet_id ASC, next_reference_attempt_at ASC NULLS FIRST, id ASC
        LIMIT ?
        FOR UPDATE SKIP LOCKED`,
        [this.policy.batchSize],
      );

      for (const row of selectedRows) {
        await this.retryOne(em, row);
      }
      if (selectedRows.length > 0) {
        await em.flush();
      }
      return selectedRows.length;
    });
  }

  private async retryOne(em: EntityManager, row: PendingReferenceRow): Promise<void> {
    const transactionEntity = await em.findOne(
      WagerTransactionEntity,
      { id: row.id },
      { populate: ['wallet', 'referenceTransaction'] },
    );
    if (!transactionEntity) {
      throw new Error(`Locked pending-reference transaction ${row.id} could not be loaded`);
    }
    const transaction = transactionEntity.toDomain();
    const walletRows = await queryRows<WalletRow>(
      em,
      `SELECT id, player_id, balance::text AS balance, currency, version,
        created_at, updated_at
      FROM wallets
      WHERE id = ?
      FOR UPDATE`,
      [row.wallet_id],
    );
    const walletRow = walletRows[0];
    if (!walletRow) {
      throw new Error(`Wallet ${row.wallet_id} for pending transaction ${row.id} disappeared`);
    }

    const wallet = Wallet.rehydrate({
      id: walletRow.id,
      playerId: walletRow.player_id,
      currency: walletRow.currency.trim(),
      balance: Money.from({
        amount: walletRow.balance,
        currency: walletRow.currency.trim(),
      }),
      version: Number(walletRow.version),
      createdAt: toDate(walletRow.created_at),
      updatedAt: toDate(walletRow.updated_at),
    });
    const originalBalance = wallet.balance;
    const originalVersion = wallet.version;
    const referenceEntity = transaction.referenceExternalTransactionId === undefined
      ? null
      : await em.findOne(
        WagerTransactionEntity,
        {
          providerId: transaction.providerId,
          externalTransactionId: transaction.referenceExternalTransactionId,
        },
        { populate: ['wallet', 'referenceTransaction'] },
      );
    const reference = referenceEntity?.toDomain();
    const reversedKinds = referenceEntity
      ? (await queryRows<{ kind: WagerTransactionKind }>(
        em,
        `SELECT kind FROM wager_transactions
        WHERE reference_transaction_id = ?
          AND status = 'PROCESSED'
          AND kind IN ('REFUND', 'ROLLBACK')`,
        [referenceEntity.id],
      )).map(({ kind }) => kind)
      : [];
    const attemptedAt = new Date();
    const expiresAt = transaction.referenceExpiresAt
      ?? new Date(toDate(row.created_at).getTime() + this.policy.ttlMs);

    const result = WagerRules.apply(transaction, wallet, {
      ledgerEntryId: randomUUID(),
      at: attemptedAt,
      ...(reference === undefined ? {} : { reference }),
      reversedKinds,
    });

    let nextAttemptAt: Date | null = null;
    if (result.status === WagerTransactionStatus.PENDING_REFERENCE) {
      const attemptCount = transaction.referenceAttempts + 1;
      const exhausted = attemptCount >= this.policy.maxAttempts
        || attemptedAt.getTime() >= expiresAt.getTime();
      if (exhausted) {
        transaction.recordReferenceAttempt(undefined);
        transaction.reject(FailureCode.REFERENCE_NOT_FOUND);
        this.metrics?.increment('wager_transactions_total', { status: WagerTransactionStatus.REJECTED });
      } else {
        const delay = referenceRetryDelay(attemptCount, this.policy);
        nextAttemptAt = new Date(attemptedAt.getTime() + delay);
        transaction.recordReferenceAttempt(nextAttemptAt);
        this.metrics?.increment('retries_total', { worker: 'reference_retry' });
      }
    }

    if (
      result.status === WagerTransactionStatus.PROCESSED
      && result.ledgerEntry
      && wallet.version !== originalVersion
    ) {
      const updatedWalletRows = await queryRows<{ id: string }>(
        em,
        `UPDATE wallets
        SET balance = ?, version = ?, updated_at = ?
        WHERE id = ? AND version = ?
        RETURNING id`,
        [
          wallet.balance.toString(),
          wallet.version,
          wallet.updatedAt,
          wallet.id,
          originalVersion,
        ],
      );
      if (updatedWalletRows.length !== 1) {
        throw new OptimisticWalletUpdateError(wallet.id);
      }
    }

    await em.getConnection().execute(
      `UPDATE wager_transactions
      SET status = ?, reference_transaction_id = ?, failure_code = ?, processed_at = ?,
        balance_after = ?, reference_attempts = ?, next_reference_attempt_at = ?,
        reference_expires_at = ?
      WHERE id = ?`,
      [
        transaction.status,
        transaction.referenceTransactionId ?? null,
        transaction.failureCode ?? null,
        transaction.processedAt ?? null,
        wallet.balance.toString(),
        transaction.referenceAttempts,
        nextAttemptAt,
        expiresAt,
        transaction.id,
      ],
      'all',
      em.getTransactionContext(),
    );

    const walletEntity = em.getReference(WalletEntity, wallet.id);
    if (result.status === WagerTransactionStatus.PROCESSED) {
      this.metrics?.increment('wager_transactions_total', { status: WagerTransactionStatus.PROCESSED });
      const processedEvent = WagerTransactionProcessed.from(
        transaction,
        wallet.balance.toJSON(),
        eventContext(transaction.id, attemptedAt),
      );
      enqueueOutbox(em, processedEvent, {
        type: 'wagerTransaction',
        entity: transactionEntity,
      });
      if (result.ledgerEntry && !originalBalance.equals(wallet.balance)) {
        em.persist(WalletLedgerEntryEntity.fromDomain(
          result.ledgerEntry,
          walletEntity,
          transactionEntity,
        ));
        enqueueOutbox(
          em,
          WalletBalanceChanged.from(
            wallet,
            result.ledgerEntry,
            eventContext(transaction.id, attemptedAt),
          ),
          { type: 'wallet', entity: walletEntity },
        );
      }
      return;
    }

    if (transaction.status === WagerTransactionStatus.REJECTED) {
      if (result.status === WagerTransactionStatus.REJECTED) {
        this.metrics?.increment('wager_transactions_total', { status: WagerTransactionStatus.REJECTED });
      }
      enqueueOutbox(
        em,
        WagerTransactionRejected.from(transaction, eventContext(transaction.id, attemptedAt)),
        { type: 'wagerTransaction', entity: transactionEntity },
      );
      return;
    }

    if (transaction.status === WagerTransactionStatus.PENDING_REFERENCE) {
      this.logger.debug(
        JSON.stringify({
          event: 'reference_retry_scheduled',
          transactionId: transaction.id,
          providerId: transaction.providerId,
          walletId: transaction.walletId,
          correlationId: transaction.id,
          attempt: transaction.referenceAttempts,
          nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
        }),
      );
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.pollOnce();
      void this.inFlight.finally(() => {
        this.inFlight = undefined;
        this.schedule(this.policy.pollIntervalMs);
      });
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    try {
      await this.retryPendingBatch();
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'reference_retry_poll_failed',
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }
  }
}

async function queryRows<T>(
  em: EntityManager,
  query: string,
  parameters: unknown[],
): Promise<T[]> {
  const result: unknown = await em.getConnection().execute(
    query,
    parameters,
    'all',
    em.getTransactionContext(),
  );
  if (Array.isArray(result)) {
    return result as T[];
  }
  if (
    typeof result === 'object'
    && result !== null
    && 'rows' in result
    && Array.isArray(result.rows)
  ) {
    return result.rows as T[];
  }
  throw new Error('Unexpected result shape from MikroORM raw SQL execution');
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function eventContext(transactionId: string, occurredAt: Date): EventContext {
  return {
    eventId: randomUUID(),
    correlationId: transactionId,
    causationId: transactionId,
    occurredAt,
  };
}

function enqueueOutbox(
  em: EntityManager,
  event: WagerTransactionProcessed
    | WagerTransactionRejected
    | WagerTransactionPendingReference
    | WalletBalanceChanged,
  aggregate: Parameters<typeof OutboxMessageEntity.fromDomain>[1],
): void {
  em.persist(OutboxMessageEntity.fromDomain(OutboxMessage.enqueue(event), aggregate));
}
