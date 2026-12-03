import { describe, expect, test } from 'bun:test';
import { FailureCode } from '../../../domain/failure-code';
import { InboxMessage } from '../../../domain/messaging/inbox-message';
import { OutboxMessage } from '../../../domain/messaging/outbox-message';
import { WagerTransactionProcessed } from '../../../domain/messaging/events';
import { Money } from '../../../domain/money/money';
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../../domain/wagering/wager-transaction';
import { Wallet } from '../../../domain/wallet/wallet';
import { WalletEntity } from './wallet.entity';
import { WagerTransactionEntity } from './wager-transaction.entity';
import { WalletLedgerEntryEntity } from './wallet-ledger-entry.entity';
import { InboxMessageEntity } from './inbox-message.entity';
import { OutboxMessageEntity } from './outbox-message.entity';

const now = new Date('2026-01-01T00:00:00.000Z');
const money = (amount: string, currency = 'BRL'): Money => Money.from({ amount, currency });

function createTransaction(
  id: string,
  kind = Kind.BET,
  referenceExternalTransactionId?: string,
): WagerTransaction {
  return WagerTransaction.create({
    id,
    providerId: 'provider-1',
    externalTransactionId: `${id}-external`,
    idempotencyKey: `${id}-key`,
    payloadHash: 'payload-hash',
    walletId: '00000000-0000-4000-8000-000000000001',
    playerId: '00000000-0000-4000-8000-000000000002',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: money('10.00'),
    createdAt: now,
    ...(referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId }),
  });
}

function createWallet(): Wallet {
  return Wallet.open({
    id: '00000000-0000-4000-8000-000000000001',
    playerId: '00000000-0000-4000-8000-000000000002',
    initialBalance: money('100.00'),
    createdAt: now,
  });
}

describe('MikroORM domain mappers', () => {
  test('maps wallet balance and version through exact decimal strings', () => {
    const wallet = createWallet();
    wallet.debit({
      money: money('0.10'),
      transactionId: '00000000-0000-4000-8000-000000000003',
      ledgerEntryId: '00000000-0000-4000-8000-000000000004',
      at: now,
    });

    const entity = WalletEntity.fromDomain(wallet);
    const restored = entity.toDomain();
    expect(entity.balanceAmount).toBe('99.90');
    expect(entity.currency).toBe('BRL');
    expect(restored.balance.toString()).toBe('99.90');
    expect(restored.version).toBe(2);
  });

  test('maps wager references and reference retry metadata through rehydrate', () => {
    const walletEntity = WalletEntity.fromDomain(createWallet());
    const reference = createTransaction('00000000-0000-4000-8000-000000000005');
    reference.markProcessed(undefined, now);
    const referenceEntity = WagerTransactionEntity.fromDomain(reference, walletEntity);

    const refund = createTransaction(
      '00000000-0000-4000-8000-000000000006',
      Kind.REFUND,
      reference.externalTransactionId,
    );
    refund.markProcessed(reference.id, now);
    const persistedRefund = WagerTransaction.rehydrate({
      id: refund.id,
      providerId: refund.providerId,
      externalTransactionId: refund.externalTransactionId,
      idempotencyKey: refund.idempotencyKey,
      payloadHash: refund.payloadHash,
      walletId: refund.walletId,
      playerId: refund.playerId,
      roundId: refund.roundId,
      gameId: refund.gameId,
      kind: refund.kind,
      money: refund.money,
      referenceExternalTransactionId: refund.referenceExternalTransactionId,
      createdAt: refund.createdAt,
      status: refund.status,
      referenceTransactionId: refund.referenceTransactionId,
      processedAt: refund.processedAt,
      failureCode: refund.failureCode,
      referenceAttempts: 4,
      nextReferenceAttemptAt: new Date(now.getTime() + 1_000),
      referenceExpiresAt: new Date(now.getTime() + 60_000),
    });

    const entity = WagerTransactionEntity.fromDomain(
      persistedRefund,
      walletEntity,
      referenceEntity,
    );
    const restored = entity.toDomain();

    expect(entity.amount).toBe('10.00');
    expect(entity.referenceTransaction?.id).toBe(reference.id);
    expect(restored.referenceTransactionId).toBe(reference.id);
    expect(restored.referenceAttempts).toBe(4);
    expect(restored.nextReferenceAttemptAt?.getTime()).toBe(now.getTime() + 1_000);
    expect(restored.referenceExpiresAt?.getTime()).toBe(now.getTime() + 60_000);
  });

  test('rejects transaction mapping when its wallet or reference relation differs', () => {
    const walletEntity = WalletEntity.fromDomain(createWallet());
    const transaction = createTransaction('00000000-0000-4000-8000-000000000007');
    expect(() => WagerTransactionEntity.fromDomain(transaction, {
      ...walletEntity,
      id: '00000000-0000-4000-8000-000000000008',
    })).toThrow();
  });

  test('maps ledger amounts, balances, and relations', () => {
    const wallet = createWallet();
    const walletEntity = WalletEntity.fromDomain(wallet);
    const transaction = createTransaction('00000000-0000-4000-8000-000000000009');
    transaction.markProcessed(undefined, now);
    const transactionEntity = WagerTransactionEntity.fromDomain(transaction, walletEntity);
    const entry = wallet.debit({
      money: transaction.money,
      transactionId: transaction.id,
      ledgerEntryId: '00000000-0000-4000-8000-000000000010',
      at: now,
    }).ledgerEntry;

    const entity = WalletLedgerEntryEntity.fromDomain(entry, walletEntity, transactionEntity);
    const restored = entity.toDomain();
    expect(entity.amount).toBe('10.00');
    expect(entity.balanceBeforeAmount).toBe('100.00');
    expect(restored.isBalanced()).toBe(true);
    expect(restored.balanceAfter.toString()).toBe('90.00');
  });

  test('maps inbox deduplication identity and processing timestamp', () => {
    const message = InboxMessage.receive({
      messageId: 'message-1',
      consumerName: 'wager-worker',
      payloadHash: 'payload-hash',
      receivedAt: now,
    });
    message.markProcessed(new Date(now.getTime() + 500));

    const entity = InboxMessageEntity.fromDomain(message);
    const restored = entity.toDomain();
    expect(entity.consumerName).toBe('wager-worker');
    expect(entity.messageId).toBe('message-1');
    expect(restored.isProcessed()).toBe(true);
    expect(restored.processedAt?.getTime()).toBe(now.getTime() + 500);
  });

  test('maps outbox aggregate relation, payload, and retry state', () => {
    const transaction = createTransaction('00000000-0000-4000-8000-000000000011');
    transaction.markProcessed(undefined, now);
    const walletEntity = WalletEntity.fromDomain(createWallet());
    const transactionEntity = WagerTransactionEntity.fromDomain(transaction, walletEntity);
    const event = WagerTransactionProcessed.from(
      transaction,
      money('90.00').toJSON(),
      {
        eventId: '00000000-0000-4000-8000-000000000012',
        correlationId: 'correlation-1',
        occurredAt: now,
      },
    );
    const outbox = OutboxMessage.enqueue(event);
    outbox.scheduleRetry(now);

    const entity = OutboxMessageEntity.fromDomain(outbox, {
      type: 'wagerTransaction',
      entity: transactionEntity,
    });
    const restored = entity.toDomain();
    expect(entity.wagerTransactionAggregate?.id).toBe(transaction.id);
    expect(entity.walletAggregate).toBeNull();
    expect(restored.payload.eventType).toBe('WagerTransactionProcessed');
    expect(restored.attempts).toBe(1);
    expect(restored.nextAttemptAt?.getTime()).toBe(now.getTime() + 1_000);
  });

  test('maps the rejected status and failure code as enum values', () => {
    const transaction = createTransaction('00000000-0000-4000-8000-000000000013');
    transaction.reject(FailureCode.INSUFFICIENT_FUNDS);
    expect(transaction.status).toBe(Status.REJECTED);
    expect(transaction.failureCode).toBe(FailureCode.INSUFFICIENT_FUNDS);
  });
});
