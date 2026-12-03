import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { MoneyCurrencyMismatchError } from '../money/errors';
import { InsufficientFundsError, InvalidWalletError } from './errors';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';
import { Wallet } from './wallet';

const money = (amount: string, currency = 'BRL'): Money => Money.from({ amount, currency });

describe('Wallet', () => {
  test('opens at version 1 and rehydrates its state', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('100.00'),
      createdAt: now,
    });

    expect(wallet.version).toBe(1);
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.updatedAt).toEqual(now);

    const restored = Wallet.rehydrate({
      id: wallet.id,
      playerId: wallet.playerId,
      currency: wallet.currency,
      balance: wallet.balance,
      version: 4,
      createdAt: wallet.createdAt,
      updatedAt: now,
    });
    expect(restored.version).toBe(4);
    expect(restored.balance.equals(wallet.balance)).toBe(true);
  });

  test('does not open a wallet with a negative initial balance', () => {
    expect(() => Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('0.00').subtract(money('0.01')),
    })).toThrow(InvalidWalletError);
  });

  test('debits balance with a matching ledger entry and increments the version', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('100.00'),
    });
    const result = wallet.debit({
      money: money('25.00'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    });

    expect(result.balance.toString()).toBe('75.00');
    expect(wallet.balance.toString()).toBe('75.00');
    expect(wallet.version).toBe(2);
    expect(result.ledgerEntry.direction).toBe(LedgerDirection.DEBIT);
    expect(result.ledgerEntry.isBalanced()).toBe(true);
  });

  test('credits balance with a matching ledger entry', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('10.00'),
    });
    const result = wallet.credit({
      money: money('2.50'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    });

    expect(result.balance.toString()).toBe('12.50');
    expect(wallet.version).toBe(2);
    expect(result.ledgerEntry.direction).toBe(LedgerDirection.CREDIT);
    expect(result.ledgerEntry.isBalanced()).toBe(true);
  });

  test('rejects overdrafts without changing state', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('5.00'),
    });
    expect(() => wallet.debit({
      money: money('5.01'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    })).toThrow(InsufficientFundsError);
    expect(wallet.balance.toString()).toBe('5.00');
    expect(wallet.version).toBe(1);
  });

  test('requires matching currencies', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('5.00'),
    });
    expect(() => wallet.credit({
      money: money('1.00', 'USD'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    })).toThrow(MoneyCurrencyMismatchError);
  });

  test('rejects a zero-value movement because ledger entries require a positive amount', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: money('5.00'),
    });
    expect(() => wallet.credit({
      money: money('0.00'),
      transactionId: 'transaction-1',
      ledgerEntryId: 'entry-1',
    })).toThrow(InvalidWalletError);
    expect(wallet.balance.toString()).toBe('5.00');
    expect(wallet.version).toBe(1);
  });
});

describe('WalletLedgerEntry', () => {
  test('rejects entries whose balances do not match their direction and amount', () => {
    expect(() => WalletLedgerEntry.create({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: LedgerDirection.DEBIT,
      money: money('2.00'),
      balanceBefore: money('10.00'),
      balanceAfter: money('9.00'),
      createdAt: new Date(),
    })).toThrow();
  });

  test('rejects a ledger entry that would create a negative balance', () => {
    expect(() => WalletLedgerEntry.create({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: LedgerDirection.DEBIT,
      money: money('11.00'),
      balanceBefore: money('10.00'),
      balanceAfter: money('0.00').subtract(money('1.00')),
      createdAt: new Date(),
    })).toThrow();
  });

  test('is immutable and exposes a defensive timestamp copy', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const entry = WalletLedgerEntry.create({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: LedgerDirection.CREDIT,
      money: money('2.00'),
      balanceBefore: money('10.00'),
      balanceAfter: money('12.00'),
      createdAt,
    });
    createdAt.setFullYear(2030);
    const exposedDate = entry.createdAt;
    exposedDate.setFullYear(2040);

    expect(Object.isFrozen(entry)).toBe(true);
    expect(entry.isBalanced()).toBe(true);
    expect(entry.createdAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

});
