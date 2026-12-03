import { describe, expect, test } from 'bun:test';
import { FailureCode } from '../failure-code';
import { Money } from '../money/money';
import { WagerTransaction, WagerTransactionKind as Kind } from '../wagering/wager-transaction';
import { Wallet } from '../wallet/wallet';
import { InvalidIntegrationEventError } from './errors';
import {
  EventContext,
  WalletBalanceChanged,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from './index';

const now = new Date('2026-01-01T00:00:00.000Z');
const context: EventContext = {
  eventId: 'event-1',
  correlationId: 'correlation-1',
  causationId: 'cause-1',
  occurredAt: now,
};
const money = (amount: string): Money => Money.from({ amount, currency: 'BRL' });

function wager(kind: Kind, id: string): WagerTransaction {
  return WagerTransaction.create({
    id,
    providerId: 'provider-1',
    externalTransactionId: `${id}-external`,
    idempotencyKey: `${id}-key`,
    payloadHash: 'hash',
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: money('10.00'),
    ...(kind === Kind.REFUND || kind === Kind.ROLLBACK
      ? { referenceExternalTransactionId: 'reference-external' }
      : {}),
  });
}

describe('Integration events', () => {
  test('serializes the standard envelope with a stable type and version', () => {
    const transaction = wager(Kind.BET, 'transaction-1');
    transaction.markProcessed(undefined, now);
    const event = WagerTransactionProcessed.from(
      transaction,
      { amount: '90.00', currency: 'BRL' },
      context,
    );

    expect(event.eventType).toBe('WagerTransactionProcessed');
    expect(event.version).toBe(1);
    expect(event.toJSON()).toEqual({
      eventId: 'event-1',
      eventType: 'WagerTransactionProcessed',
      aggregateId: 'transaction-1',
      correlationId: 'correlation-1',
      causationId: 'cause-1',
      occurredAt: '2026-01-01T00:00:00.000Z',
      version: 1,
      data: {
        transactionId: 'transaction-1',
        providerId: 'provider-1',
        externalTransactionId: 'transaction-1-external',
        walletId: 'wallet-1',
        playerId: 'player-1',
        kind: Kind.BET,
        money: { amount: '10.00', currency: 'BRL' },
        balance: { amount: '90.00', currency: 'BRL' },
      },
    });
    expect(event.data.money).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(event.data.money).not.toBeInstanceOf(Money);
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.data)).toBe(true);
    expect(Object.isFrozen(event.data.money)).toBe(true);
  });

  test('builds a rejected event with its machine-readable failure code', () => {
    const transaction = wager(Kind.BET, 'transaction-rejected');
    transaction.reject(FailureCode.INSUFFICIENT_FUNDS);
    const event = WagerTransactionRejected.from(transaction, context);

    expect(event.eventType).toBe('WagerTransactionRejected');
    expect(event.data.failureCode).toBe(FailureCode.INSUFFICIENT_FUNDS);
    expect(event.data.money).toEqual({ amount: '10.00', currency: 'BRL' });
  });

  test('builds a pending-reference event from a waiting transaction', () => {
    const transaction = wager(Kind.REFUND, 'transaction-pending');
    transaction.markPendingReference();
    const event = WagerTransactionPendingReference.from(transaction, context);

    expect(event.eventType).toBe('WagerTransactionPendingReference');
    expect(event.data.referenceExternalTransactionId).toBe('reference-external');
  });

  test('builds WalletBalanceChanged with exact MoneyProps and wallet version', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('100.00'),
      createdAt: now,
    });
    const movement = wallet.debit({
      money: money('10.00'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
      at: now,
    });
    const event = WalletBalanceChanged.from(wallet, movement.ledgerEntry, context);

    expect(event.eventType).toBe('WalletBalanceChanged');
    expect(event.data).toEqual({
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: 'DEBIT',
      money: { amount: '10.00', currency: 'BRL' },
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '90.00', currency: 'BRL' },
      walletVersion: 2,
    });
    expect(event.data.money).not.toBeInstanceOf(Money);
  });

  test('does not create events for transactions in the wrong state', () => {
    expect(() => WagerTransactionProcessed.from(
      wager(Kind.BET, 'pending'),
      { amount: '100.00', currency: 'BRL' },
      context,
    )).toThrow(InvalidIntegrationEventError);
    expect(() => WagerTransactionRejected.from(wager(Kind.BET, 'pending'), context))
      .toThrow(InvalidIntegrationEventError);
    expect(() => WagerTransactionPendingReference.from(wager(Kind.BET, 'pending'), context))
      .toThrow(InvalidIntegrationEventError);
  });

  test('does not create balance event for an entry from another wallet', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('100.00'),
    });
    const otherWallet = Wallet.open({
      id: 'wallet-2',
      playerId: 'player-2',
      initialBalance: money('100.00'),
    });
    const entry = otherWallet.credit({
      money: money('1.00'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    }).ledgerEntry;

    expect(() => WalletBalanceChanged.from(wallet, entry, context))
      .toThrow(InvalidIntegrationEventError);
  });
});
