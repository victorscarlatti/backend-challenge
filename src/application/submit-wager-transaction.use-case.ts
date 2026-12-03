import { createHash, randomUUID } from 'node:crypto';
import { EntityManager } from '@mikro-orm/core';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../domain/messaging/events';
import { EventContext } from '../domain/messaging/integration-event';
import { OutboxMessage } from '../domain/messaging/outbox-message';
import { InboxMessage } from '../domain/messaging/inbox-message';
import { Money, MoneyProps } from '../domain/money/money';
import { FailureCode } from '../domain/failure-code';
import { WagerRules } from '../domain/wagering/wager-rules';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../domain/wagering/wager-transaction';
import { Wallet } from '../domain/wallet/wallet';
import { WalletEntity } from '../infrastructure/persistence/entities/wallet.entity';
import { WalletLedgerEntryEntity } from '../infrastructure/persistence/entities/wallet-ledger-entry.entity';
import { OutboxMessageEntity } from '../infrastructure/persistence/entities/outbox-message.entity';
import { WagerTransactionEntity } from '../infrastructure/persistence/entities/wager-transaction.entity';
import { InboxMessageEntity } from '../infrastructure/persistence/entities/inbox-message.entity';
import { MetricsService } from '../infrastructure/observability/metrics.service';
import { getDatabaseErrorDetails } from './database-errors';
import {
  InboxPayloadMismatchError,
  InvalidWagerSubmissionError,
  OptimisticWalletUpdateError,
} from './errors';

interface WagerSubmission {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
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

export interface WagerSubmissionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps | null;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
}

export interface InboxDelivery {
  consumerName: string;
  messageId: string;
  payloadHash: string;
}

export type SubmitWagerTransactionResult =
  | WagerSubmissionResult
  | { type: 'IDEMPOTENCY_CONFLICT' }
  | { type: 'INBOX_DUPLICATE' };

@Injectable()
export class SubmitWagerTransactionUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
    @Optional()
    private readonly metrics?: MetricsService,
  ) { }

  async execute(
    idempotencyKey: string | undefined,
    body: unknown,
    inboxDelivery?: InboxDelivery,
  ): Promise<SubmitWagerTransactionResult> {
    const startedAt = Date.now();
    let statusLabel = 'ERROR';
    try {
      const result = await this.executeCore(idempotencyKey, body, inboxDelivery);
      if ('type' in result) {
        if (result.type === 'IDEMPOTENCY_CONFLICT') {
          this.metrics?.increment('idempotency_conflicts_total');
          statusLabel = 'IDEMPOTENCY_CONFLICT';
        } else {
          this.metrics?.increment('inbox_duplicates_total');
          statusLabel = 'INBOX_DUPLICATE';
        }
      } else {
        statusLabel = result.status;
        if (result.idempotentReplay) {
          this.metrics?.increment('idempotent_replays_total');
        } else {
          this.metrics?.increment('wager_transactions_total', { status: result.status });
        }
      }
      return result;
    } finally {
      this.metrics?.observe('wager_processing_duration_ms', Date.now() - startedAt, {
        status: statusLabel,
      });
    }
  }

  private async executeCore(
    idempotencyKey: string | undefined,
    body: unknown,
    inboxDelivery?: InboxDelivery,
  ): Promise<SubmitWagerTransactionResult> {
    const key = validateIdempotencyKey(idempotencyKey);
    const submission = this.validate(body);
    const payloadHash = hashBusinessPayload(submission);
    const transactionId = randomUUID();
    const createdAt = new Date();
    const transaction = WagerTransaction.create({
      id: transactionId,
      providerId: submission.providerId,
      externalTransactionId: submission.externalTransactionId,
      idempotencyKey: key,
      payloadHash,
      walletId: submission.walletId,
      playerId: submission.playerId,
      roundId: submission.roundId,
      gameId: submission.gameId,
      kind: submission.kind,
      money: submission.money,
      ...(submission.referenceExternalTransactionId === undefined
        ? {}
        : { referenceExternalTransactionId: submission.referenceExternalTransactionId }),
      createdAt,
    });

    try {
      return await this.entityManager.transactional(async (em) => {
        const inboxMessage = inboxDelivery
          ? await receiveInboxMessage(em, inboxDelivery)
          : undefined;
        if (inboxDelivery && inboxMessage === null) {
          return { type: 'INBOX_DUPLICATE' };
        }
        const complete = async (
          result: SubmitWagerTransactionResult,
        ): Promise<SubmitWagerTransactionResult> => {
          if (inboxMessage) {
            inboxMessage.markProcessed(new Date());
            const markedRows = await queryRows<{ message_id: string }>(
              em,
              `UPDATE inbox_messages
              SET processed_at = ?
              WHERE consumer_name = ? AND message_id = ?
              RETURNING message_id`,
              [
                inboxMessage.processedAt,
                inboxMessage.consumerName,
                inboxMessage.messageId,
              ],
            );
            if (markedRows.length !== 1) {
              throw new Error(
                `Inbox message ${inboxMessage.consumerName}/${inboxMessage.messageId} disappeared`,
              );
            }
          }
          return result;
        };

        const alreadyStored = await em.findOne(
          WagerTransactionEntity,
          { idempotencyKey: key },
          { populate: ['wallet', 'referenceTransaction'] },
        );
        if (alreadyStored) {
          return complete(replayResult(alreadyStored, payloadHash));
        }

        // Check before INSERT because the schema's immediate wallet foreign keys reject unknown wallets.
        const candidateRows = await queryRows<Pick<WalletRow, 'id' | 'player_id' | 'currency'>>(
          em,
          'SELECT id, player_id, currency FROM wallets WHERE id = ?',
          [submission.walletId],
        );
        const candidate = candidateRows[0];
        if (!candidate) {
          transaction.reject(FailureCode.WALLET_NOT_FOUND);
          return complete(rejectedWithoutWallet(transaction));
        }
        if (candidate.player_id !== submission.playerId) {
          transaction.reject(FailureCode.WALLET_NOT_FOUND);
          return complete(rejectedWithoutWallet(transaction));
        }
        if (candidate.currency.trim() !== submission.money.currency) {
          transaction.reject(FailureCode.CURRENCY_MISMATCH);
          return complete(rejectedWithoutWallet(transaction));
        }

        // Lock before INSERT: its wallet foreign key takes a key-share lock that can deadlock with FOR UPDATE upgrades.
        const lockedRows = await queryRows<WalletRow>(
          em,
          `SELECT id, player_id, balance::text AS balance, currency, version,
            created_at, updated_at
          FROM wallets
          WHERE id = ?
          FOR UPDATE`,
          [submission.walletId],
        );
        const lockedWallet = lockedRows[0];
        if (!lockedWallet) {
          throw new Error(`Wallet ${submission.walletId} disappeared after submission validation`);
        }

        const wallet = Wallet.rehydrate({
          id: lockedWallet.id,
          playerId: lockedWallet.player_id,
          currency: lockedWallet.currency.trim(),
          balance: Money.from({
            amount: lockedWallet.balance,
            currency: lockedWallet.currency.trim(),
          }),
          version: Number(lockedWallet.version),
          createdAt: toDate(lockedWallet.created_at),
          updatedAt: toDate(lockedWallet.updated_at),
        });
        const originalBalance = wallet.balance;
        const originalVersion = wallet.version;

        const insertRows = await queryRows<{ id: string }>(
          em,
          `INSERT INTO wager_transactions (
            id, provider_id, external_transaction_id, idempotency_key, payload_hash,
            wallet_id, player_id, round_id, game_id, kind, amount, currency, status,
            reference_external_transaction_id, created_at, reference_attempts
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT DO NOTHING
          RETURNING id`,
          [
            transaction.id,
            transaction.providerId,
            transaction.externalTransactionId,
            transaction.idempotencyKey,
            transaction.payloadHash,
            transaction.walletId,
            transaction.playerId,
            transaction.roundId,
            transaction.gameId,
            transaction.kind,
            transaction.money.toString(),
            transaction.money.currency,
            transaction.status,
            transaction.referenceExternalTransactionId ?? null,
            transaction.createdAt,
          ],
        );

        if (insertRows.length === 0) {
          const existing = await em.findOne(
            WagerTransactionEntity,
            { idempotencyKey: key },
            { populate: ['wallet', 'referenceTransaction'] },
          );
          if (!existing) {
            return complete({ type: 'IDEMPOTENCY_CONFLICT' });
          }
          return complete(replayResult(existing, payloadHash));
        }

        const referenceEntity = submission.referenceExternalTransactionId === undefined
          ? null
          : await em.findOne(
            WagerTransactionEntity,
            {
              providerId: submission.providerId,
              externalTransactionId: submission.referenceExternalTransactionId,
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
          )).map((row) => row.kind)
          : [];
        const processedAt = new Date();
        const ruleResult = WagerRules.apply(transaction, wallet, {
          ledgerEntryId: randomUUID(),
          at: processedAt,
          ...(reference === undefined ? {} : { reference }),
          reversedKinds,
        });

        if (ruleResult.status === WagerTransactionStatus.PROCESSED
          && ruleResult.ledgerEntry
          && wallet.version !== originalVersion) {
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

        const pendingReferenceAt = transaction.status === WagerTransactionStatus.PENDING_REFERENCE
          ? processedAt
          : null;
        await em.getConnection().execute(
          `UPDATE wager_transactions
          SET status = ?, reference_transaction_id = ?, failure_code = ?, processed_at = ?,
            balance_after = ?, reference_attempts = ?, next_reference_attempt_at = ?
          WHERE id = ?`,
          [
            transaction.status,
            transaction.referenceTransactionId ?? null,
            transaction.failureCode ?? null,
            transaction.processedAt ?? null,
            wallet.balance.toString(),
            transaction.referenceAttempts,
            pendingReferenceAt,
            transaction.id,
          ],
          'all',
          em.getTransactionContext(),
        );

        const walletEntity = em.getReference(WalletEntity, wallet.id);
        const transactionEntity = await em.findOne(
          WagerTransactionEntity,
          { id: transaction.id },
          { populate: ['wallet'] },
        );
        if (!transactionEntity) {
          throw new Error(`Persisted wager transaction ${transaction.id} could not be reloaded`);
        }

        if (ruleResult.status === WagerTransactionStatus.PROCESSED) {
          const processedEvent = WagerTransactionProcessed.from(
            transaction,
            wallet.balance.toJSON(),
            eventContext(transaction.id, processedAt),
          );
          enqueueOutbox(em, processedEvent, {
            type: 'wagerTransaction',
            entity: transactionEntity,
          });
          if (ruleResult.ledgerEntry && !originalBalance.equals(wallet.balance)) {
            const ledgerEntity = WalletLedgerEntryEntity.fromDomain(
              ruleResult.ledgerEntry,
              walletEntity,
              transactionEntity,
            );
            em.persist(ledgerEntity);
            const balanceEvent = WalletBalanceChanged.from(
              wallet,
              ruleResult.ledgerEntry,
              eventContext(transaction.id, processedAt),
            );
            enqueueOutbox(em, balanceEvent, { type: 'wallet', entity: walletEntity });
          }
        } else if (ruleResult.status === WagerTransactionStatus.REJECTED) {
          const rejectedEvent = WagerTransactionRejected.from(
            transaction,
            eventContext(transaction.id, processedAt),
          );
          enqueueOutbox(em, rejectedEvent, {
            type: 'wagerTransaction',
            entity: transactionEntity,
          });
        } else {
          const pendingEvent = WagerTransactionPendingReference.from(
            transaction,
            eventContext(transaction.id, processedAt),
          );
          enqueueOutbox(em, pendingEvent, {
            type: 'wagerTransaction',
            entity: transactionEntity,
          });
        }

        await em.flush();
        return complete({
          transactionId: transaction.id,
          status: transaction.status,
          balance: wallet.balance.toJSON(),
          ...(transaction.failureCode === undefined
            ? {}
            : { failureCode: transaction.failureCode }),
          idempotentReplay: false,
        });
      });
    } catch (error) {
      const details = getDatabaseErrorDetails(error);
      if (details.code === '40P01' || details.code === '55P03') {
        this.metrics?.increment('lock_conflicts_total');
      }
      if (
        details.code === '23505'
        && details.constraint === 'wager_transactions_provider_external_unique'
      ) {
        return { type: 'IDEMPOTENCY_CONFLICT' };
      }
      if (
        details.code === '23503'
        && [
          'wager_transactions_wallet_fk',
          'wager_transactions_wallet_currency_fk',
          'wager_transactions_wallet_player_currency_fk',
        ].includes(details.constraint ?? '')
      ) {
        const rejected = WagerTransaction.create({
          id: transactionId,
          providerId: submission.providerId,
          externalTransactionId: submission.externalTransactionId,
          idempotencyKey: key,
          payloadHash,
          walletId: submission.walletId,
          playerId: submission.playerId,
          roundId: submission.roundId,
          gameId: submission.gameId,
          kind: submission.kind,
          money: submission.money,
          ...(submission.referenceExternalTransactionId === undefined
            ? {}
            : { referenceExternalTransactionId: submission.referenceExternalTransactionId }),
          createdAt,
        });
        rejected.reject(
          details.constraint === 'wager_transactions_wallet_currency_fk'
            ? FailureCode.CURRENCY_MISMATCH
            : FailureCode.WALLET_NOT_FOUND,
        );
        return rejectedWithoutWallet(rejected);
      }
      throw error;
    }
  }

  private validate(body: unknown): WagerSubmission {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new InvalidWagerSubmissionError('Request body must be an object');
    }

    const value = body as Record<string, unknown>;
    const providerId = requiredString(value.providerId, 'providerId', 128);
    const externalTransactionId = requiredString(
      value.externalTransactionId,
      'externalTransactionId',
      255,
    );
    const playerId = requiredUuid(value.playerId, 'playerId');
    const walletId = requiredUuid(value.walletId, 'walletId');
    const roundId = requiredString(value.roundId, 'roundId', 255);
    const gameId = requiredString(value.gameId, 'gameId', 255);
    if (
      typeof value.kind !== 'string'
      || !Object.values(WagerTransactionKind).includes(value.kind as WagerTransactionKind)
      || value.kind === WagerTransactionKind.OPENING
    ) {
      throw new InvalidWagerSubmissionError('kind must be a supported external wager transaction kind');
    }

    let money: Money;
    try {
      money = Money.from(parseMoney(value.money));
    } catch (error) {
      throw new InvalidWagerSubmissionError(
        error instanceof Error ? error.message : 'money is invalid',
      );
    }
    if (!money.isPositive()) {
      throw new InvalidWagerSubmissionError('money.amount must be greater than zero');
    }

    const referenceExternalTransactionId = value.referenceExternalTransactionId === undefined
      ? undefined
      : requiredString(value.referenceExternalTransactionId, 'referenceExternalTransactionId', 255);

    return {
      providerId,
      externalTransactionId,
      playerId,
      walletId,
      roundId,
      gameId,
      kind: value.kind as WagerTransactionKind,
      money,
      ...(referenceExternalTransactionId === undefined
        ? {}
        : { referenceExternalTransactionId }),
    };
  }
}

function parseMoney(value: unknown): MoneyProps {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidWagerSubmissionError('money must be an object');
  }
  const money = value as Record<string, unknown>;
  if (typeof money.amount !== 'string' || typeof money.currency !== 'string') {
    throw new InvalidWagerSubmissionError('money requires string amount and currency');
  }
  return { amount: money.amount, currency: money.currency };
}

function requiredString(value: unknown, name: string, maxLength: number): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > maxLength
  ) {
    throw new InvalidWagerSubmissionError(`${name} is required and must be at most ${maxLength} characters`);
  }
  return value;
}

function requiredUuid(value: unknown, name: string): string {
  if (
    typeof value !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new InvalidWagerSubmissionError(`${name} must be a UUID`);
  }
  return value;
}

function hashBusinessPayload(submission: WagerSubmission): string {
  // SHA-256 of recursively key-sorted JSON for providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, and money; the Idempotency-Key header is excluded.
  const fields = {
    providerId: submission.providerId,
    externalTransactionId: submission.externalTransactionId,
    playerId: submission.playerId,
    walletId: submission.walletId,
    roundId: submission.roundId,
    gameId: submission.gameId,
    kind: submission.kind,
    money: submission.money.toJSON(),
  };
  return createHash('sha256').update(canonicalJson(fields)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new InvalidWagerSubmissionError('Payload contains a value that cannot be serialized');
  }
  return encoded;
}

function validateIdempotencyKey(value: string | undefined): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 255
    || value.trim().length === 0
  ) {
    throw new InvalidWagerSubmissionError('A non-empty Idempotency-Key header is required');
  }
  return value;
}

function replayResult(
  existing: WagerTransactionEntity,
  payloadHash: string,
): SubmitWagerTransactionResult {
  const transaction = existing.toDomain();
  if (!transaction.matchesPayload(payloadHash)) {
    return { type: 'IDEMPOTENCY_CONFLICT' };
  }
  const balance = existing.balanceAfterAmount === null
    ? null
    : Money.from({
      amount: existing.balanceAfterAmount,
      currency: existing.currency.trim(),
    }).toJSON();
  return {
    transactionId: transaction.id,
    status: transaction.status,
    balance,
    ...(transaction.failureCode === undefined ? {} : { failureCode: transaction.failureCode }),
    idempotentReplay: true,
  };
}

async function receiveInboxMessage(
  em: EntityManager,
  delivery: InboxDelivery,
): Promise<InboxMessage | null> {
  const inboxMessage = InboxMessage.receive({
    messageId: delivery.messageId,
    consumerName: delivery.consumerName,
    payloadHash: delivery.payloadHash,
  });
  const inserted = await queryRows<{ message_id: string }>(
    em,
    `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (consumer_name, message_id) DO NOTHING
    RETURNING message_id`,
    [
      inboxMessage.consumerName,
      inboxMessage.messageId,
      inboxMessage.payloadHash,
      inboxMessage.receivedAt,
    ],
  );
  if (inserted.length > 0) {
    return inboxMessage;
  }

  const existing = await em.findOne(InboxMessageEntity, {
    consumerName: delivery.consumerName,
    messageId: delivery.messageId,
  });
  if (!existing) {
    throw new Error(
      `Inbox conflict row ${delivery.consumerName}/${delivery.messageId} could not be loaded`,
    );
  }
  if (existing.payloadHash !== delivery.payloadHash) {
    throw new InboxPayloadMismatchError(delivery.consumerName, delivery.messageId);
  }
  const restored = existing.toDomain();
  return restored.isProcessed() ? null : restored;
}

function rejectedWithoutWallet(transaction: WagerTransaction): WagerSubmissionResult {
  if (transaction.status !== WagerTransactionStatus.REJECTED || !transaction.failureCode) {
    throw new Error('Expected rejected transaction for wallet validation failure');
  }
  return {
    transactionId: transaction.id,
    status: transaction.status,
    balance: null,
    failureCode: transaction.failureCode,
    idempotentReplay: false,
  };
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
