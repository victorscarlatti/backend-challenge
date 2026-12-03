import { createHash, randomUUID } from 'node:crypto';
import { EntityManager } from '@mikro-orm/core';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from '../domain/messaging/events';
import { OutboxMessage } from '../domain/messaging/outbox-message';
import { Money } from '../domain/money/money';
import { WagerTransaction } from '../domain/wagering/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../domain/wallet/wallet-ledger-entry';
import { Wallet } from '../domain/wallet/wallet';
import { InvalidLedgerQueryError } from './errors';
import { MetricsService } from '../infrastructure/observability/metrics.service';
import {
  OutboxMessageEntity,
  WalletEntity,
  WalletLedgerEntryEntity,
  WagerTransactionEntity,
} from '../infrastructure/persistence/entities';
import { getDatabaseErrorDetails } from './database-errors';
import { InvalidWalletRequestError } from './errors';

export interface CreatedWallet {
  id: string;
  playerId: string;
  balance: ReturnType<Money['toJSON']>;
  version: number;
}

export type CreateWalletResult = CreatedWallet | { type: 'DUPLICATE_WALLET' };

@Injectable()
export class CreateWalletUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(body: unknown): Promise<CreateWalletResult> {
    const request = validateWalletRequest(body);
    const now = new Date();
    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: request.playerId,
      initialBalance: request.initialBalance,
      createdAt: now,
    });

    try {
      await this.entityManager.transactional(async (em) => {
        const walletEntity = WalletEntity.fromDomain(wallet);
        em.persist(walletEntity);

        if (request.initialBalance.isPositive()) {
          const transactionId = randomUUID();
          const openingTransaction = WagerTransaction.createOpening({
            id: transactionId,
            providerId: 'internal',
            externalTransactionId: `wallet-opening:${wallet.id}`,
            idempotencyKey: `wallet-opening:${wallet.id}`,
            payloadHash: createHash('sha256')
              .update(JSON.stringify({ walletId: wallet.id, money: request.initialBalance.toJSON() }))
              .digest('hex'),
            walletId: wallet.id,
            playerId: wallet.playerId,
            roundId: 'wallet-opening',
            gameId: 'wallet-opening',
            money: request.initialBalance,
            createdAt: now,
          });
          openingTransaction.markProcessed(undefined, now);
          const transactionEntity = WagerTransactionEntity.fromDomain(
            openingTransaction,
            walletEntity,
          );
          transactionEntity.balanceAfterAmount = wallet.balance.toString();
          const ledgerEntry = WalletLedgerEntry.create({
            id: randomUUID(),
            walletId: wallet.id,
            transactionId,
            direction: LedgerDirection.CREDIT,
            money: request.initialBalance,
            balanceBefore: Money.zero(wallet.currency),
            balanceAfter: wallet.balance,
            createdAt: now,
          });
          const ledgerEntity = WalletLedgerEntryEntity.fromDomain(
            ledgerEntry,
            walletEntity,
            transactionEntity,
          );

          em.persist(transactionEntity);
          em.persist(ledgerEntity);
          em.persist(OutboxMessageEntity.fromDomain(
            OutboxMessage.enqueue(WagerTransactionProcessed.from(
              openingTransaction,
              wallet.balance.toJSON(),
              {
                eventId: randomUUID(),
                correlationId: wallet.id,
                causationId: wallet.id,
                occurredAt: now,
              },
            )),
            { type: 'wagerTransaction', entity: transactionEntity },
          ));
          em.persist(OutboxMessageEntity.fromDomain(
            OutboxMessage.enqueue(WalletBalanceChanged.from(
              wallet,
              ledgerEntry,
              {
                eventId: randomUUID(),
                correlationId: wallet.id,
                causationId: transactionId,
                occurredAt: now,
              },
            )),
            { type: 'wallet', entity: walletEntity },
          ));
        }

        await em.flush();
      });
    } catch (error) {
      const details = getDatabaseErrorDetails(error);
      if (
        details.code === '23505'
        && details.constraint === 'wallets_player_currency_unique'
      ) {
        return { type: 'DUPLICATE_WALLET' };
      }
      throw error;
    }

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}

@Injectable()
export class GetWalletUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(id: string): Promise<Wallet | null> {
    const entity = await this.entityManager.findOne(WalletEntity, { id });
    return entity?.toDomain() ?? null;
  }
}

export interface WagerTransactionDetails {
  transaction: WagerTransaction;
  balanceAfter: ReturnType<Money['toJSON']> | null;
}

@Injectable()
export class GetWagerTransactionUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(id: string): Promise<WagerTransactionDetails | null> {
    const entity = await this.entityManager.findOne(
      WagerTransactionEntity,
      { id },
      { populate: ['wallet', 'referenceTransaction'] },
    );
    if (!entity) {
      return null;
    }
    return {
      transaction: entity.toDomain(),
      balanceAfter: entity.balanceAfterAmount === null
        ? null
        : Money.from({
          amount: entity.balanceAfterAmount,
          currency: entity.currency.trim(),
        }).toJSON(),
    };
  }
}

export interface WalletLedgerPage {
  walletId: string;
  entries: Array<{
    id: string;
    transactionId: string;
    direction: LedgerDirection;
    money: ReturnType<Money['toJSON']>;
    balanceBefore: ReturnType<Money['toJSON']>;
    balanceAfter: ReturnType<Money['toJSON']>;
    createdAt: string;
  }>;
  nextCursor: string | null;
}

interface WalletLedgerRow {
  id: string;
  transaction_id: string;
  direction: LedgerDirection;
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
  created_at: Date | string;
}

@Injectable()
export class GetWalletLedgerUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(walletId: string, cursor?: string, limit = 50): Promise<WalletLedgerPage | null> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidLedgerQueryError('limit must be an integer between 1 and 100');
    }
    const wallet = await this.entityManager.findOne(WalletEntity, { id: walletId });
    if (!wallet) {
      return null;
    }
    const decoded = cursor === undefined ? undefined : decodeLedgerCursor(cursor);
    const cursorClause = decoded === undefined
      ? ''
      : 'AND (created_at, id) < (?, ?)';
    const parameters: unknown[] = [walletId];
    if (decoded !== undefined) {
      parameters.push(decoded.createdAt, decoded.id);
    }
    parameters.push(limit + 1);
    const rows = await queryRows<WalletLedgerRow>(
      this.entityManager,
      `SELECT id, transaction_id, direction, amount::text AS amount, currency,
        balance_before::text AS balance_before, balance_after::text AS balance_after, created_at
      FROM wallet_ledger_entries
      WHERE wallet_id = ? ${cursorClause}
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
      parameters,
    );
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const lastRow = pageRows[pageRows.length - 1];
    return {
      walletId,
      entries: pageRows.map((row) => {
        const currency = row.currency.trim();
        return {
          id: row.id,
          transactionId: row.transaction_id,
          direction: row.direction,
          money: Money.from({ amount: row.amount, currency }).toJSON(),
          balanceBefore: Money.from({ amount: row.balance_before, currency }).toJSON(),
          balanceAfter: Money.from({ amount: row.balance_after, currency }).toJSON(),
          createdAt: toDate(row.created_at).toISOString(),
        };
      }),
      nextCursor: hasMore && lastRow
        ? encodeLedgerCursor({ createdAt: toDate(lastRow.created_at).toISOString(), id: lastRow.id })
        : null,
    };
  }
}

@Injectable()
export class GetWagerTransactionByProviderUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransactionDetails | null> {
    const entity = await this.entityManager.findOne(
      WagerTransactionEntity,
      { providerId, externalTransactionId },
      { populate: ['wallet', 'referenceTransaction'] },
    );
    if (!entity) {
      return null;
    }
    return {
      transaction: entity.toDomain(),
      balanceAfter: entity.balanceAfterAmount === null
        ? null
        : Money.from({
          amount: entity.balanceAfterAmount,
          currency: entity.currency.trim(),
        }).toJSON(),
    };
  }
}

export interface WalletReconciliation {
  walletId: string;
  storedBalance: ReturnType<Money['toJSON']>;
  calculatedBalance: ReturnType<Money['toJSON']>;
  difference: ReturnType<Money['toJSON']>;
  consistent: boolean;
  checkedEntries: number;
}

interface ReconciliationRow {
  wallet_id: string;
  stored_balance: string;
  currency: string;
  ledger_id: string | null;
  direction: LedgerDirection | null;
  amount: string | null;
  balance_before: string | null;
  balance_after: string | null;
}

@Injectable()
export class ReconcileWalletUseCase {
  private readonly logger = new Logger(ReconcileWalletUseCase.name);

  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
    @Optional()
    private readonly metrics?: MetricsService,
  ) { }

  async execute(walletId: string): Promise<WalletReconciliation | null> {
    const rows = await queryRows<ReconciliationRow>(
      this.entityManager,
      `SELECT w.id AS wallet_id, w.balance::text AS stored_balance, w.currency,
        l.id AS ledger_id, l.direction, l.amount::text AS amount,
        l.balance_before::text AS balance_before, l.balance_after::text AS balance_after
      FROM wallets w
      LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
      WHERE w.id = ?
      ORDER BY l.created_at ASC NULLS FIRST, l.id ASC NULLS FIRST`,
      [walletId],
    );
    const first = rows[0];
    if (!first) {
      return null;
    }
    const currency = first.currency.trim();
    const storedBalance = Money.from({ amount: first.stored_balance, currency });
    let calculatedBalance = Money.zero(currency);
    let consistent = true;
    let checkedEntries = 0;
    for (const row of rows) {
      if (row.ledger_id === null) {
        continue;
      }
      if (
        row.direction === null
        || row.amount === null
        || row.balance_before === null
        || row.balance_after === null
      ) {
        throw new Error(`Ledger row ${row.ledger_id} has incomplete persisted values`);
      }
      const amount = Money.from({ amount: row.amount, currency });
      const before = Money.from({ amount: row.balance_before, currency });
      const after = Money.from({ amount: row.balance_after, currency });
      if (!calculatedBalance.equals(before)) {
        consistent = false;
      }
      calculatedBalance = row.direction === LedgerDirection.CREDIT
        ? calculatedBalance.add(amount)
        : calculatedBalance.subtract(amount);
      if (!calculatedBalance.equals(after)) {
        consistent = false;
      }
      checkedEntries += 1;
    }
    if (!calculatedBalance.equals(storedBalance)) {
      consistent = false;
    }
    const result = {
      walletId,
      storedBalance: storedBalance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: calculatedBalance.subtract(storedBalance).toJSON(),
      consistent,
      checkedEntries,
    };
    this.metrics?.increment('wallet_reconciliations_total', {
      result: consistent ? 'consistent' : 'inconsistent',
    });
    if (!consistent) {
      this.logger.error(JSON.stringify({
        event: 'wallet_reconciliation_mismatch',
        walletId,
        checkedEntries,
      }));
    }
    return result;
  }
}

function validateWalletRequest(body: unknown): {
  playerId: string;
  initialBalance: Money;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidWalletRequestError('Request body must be an object');
  }
  const request = body as Record<string, unknown>;
  if (
    typeof request.playerId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.playerId)
  ) {
    throw new InvalidWalletRequestError('playerId must be a UUID');
  }
  if (typeof request.initialBalance !== 'object'
    || request.initialBalance === null
    || Array.isArray(request.initialBalance)) {
    throw new InvalidWalletRequestError('initialBalance must be a money object');
  }

  const initialBalance = request.initialBalance as Record<string, unknown>;
  if (
    typeof initialBalance.amount !== 'string'
    || typeof initialBalance.currency !== 'string'
  ) {
    throw new InvalidWalletRequestError('initialBalance requires string amount and currency');
  }

  try {
    return {
      playerId: request.playerId,
      initialBalance: Money.from({
        amount: initialBalance.amount,
        currency: initialBalance.currency,
      }),
    };
  } catch (error) {
    throw new InvalidWalletRequestError(
      error instanceof Error ? error.message : 'initialBalance is invalid',
    );
  }
}

function decodeLedgerCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    if (cursor.length === 0 || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
      throw new Error('invalid cursor encoding');
    }
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('not an object');
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.createdAt !== 'string'
      || !Number.isFinite(Date.parse(record.createdAt))
      || typeof record.id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.id)
    ) {
      throw new Error('invalid cursor fields');
    }
    return { createdAt: new Date(record.createdAt), id: record.id };
  } catch {
    throw new InvalidLedgerQueryError('cursor is invalid');
  }
}

function encodeLedgerCursor(value: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function queryRows<T>(
  entityManager: EntityManager,
  query: string,
  parameters: unknown[],
): Promise<T[]> {
  const result: unknown = await entityManager.getConnection().execute(
    query,
    parameters,
    'all',
    entityManager.getTransactionContext(),
  );
  if (Array.isArray(result)) {
    return result as T[];
  }
  if (typeof result === 'object' && result !== null && 'rows' in result && Array.isArray(result.rows)) {
    return result.rows as T[];
  }
  throw new Error('Unexpected result shape from MikroORM raw SQL execution');
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
