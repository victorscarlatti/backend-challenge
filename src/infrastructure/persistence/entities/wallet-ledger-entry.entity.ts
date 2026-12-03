import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';
import { Money } from '../../../domain/money/money';
import { LedgerEntryState, LedgerDirection, WalletLedgerEntry } from '../../../domain/wallet/wallet-ledger-entry';
import { InvalidPersistenceMappingError } from '../errors';
import { WalletEntity } from './wallet.entity';
import { WagerTransactionEntity } from './wager-transaction.entity';

@Entity({ tableName: 'wallet_ledger_entries' })
export class WalletLedgerEntryEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @ManyToOne(() => WalletEntity, {
    fieldName: 'wallet_id',
    deleteRule: 'restrict',
  })
  wallet!: WalletEntity;

  @ManyToOne(() => WagerTransactionEntity, {
    fieldName: 'transaction_id',
    deleteRule: 'restrict',
  })
  transaction!: WagerTransactionEntity;

  @Property({ type: 'string', length: 16 })
  direction!: LedgerDirection;

  @Property({ columnType: 'numeric(19,2)', fieldName: 'amount' })
  amount!: string;

  @Property({ type: 'string', length: 3, columnType: 'char(3)' })
  currency!: string;

  @Property({ columnType: 'numeric(19,2)', fieldName: 'balance_before' })
  balanceBeforeAmount!: string;

  @Property({ columnType: 'numeric(19,2)', fieldName: 'balance_after' })
  balanceAfterAmount!: string;

  @Property({ type: 'Date', columnType: 'timestamptz', fieldName: 'created_at' })
  createdAt!: Date;

  static fromDomain(
    entry: WalletLedgerEntry,
    wallet: WalletEntity,
    transaction: WagerTransactionEntity,
  ): WalletLedgerEntryEntity {
    if (wallet.id !== entry.walletId || transaction.id !== entry.transactionId) {
      throw new InvalidPersistenceMappingError('Ledger entry relations do not match');
    }
    if (transaction.wallet.id !== wallet.id) {
      throw new InvalidPersistenceMappingError('Ledger transaction belongs to a different wallet');
    }

    const entity = new WalletLedgerEntryEntity();
    entity.id = entry.id;
    entity.wallet = wallet;
    entity.transaction = transaction;
    entity.direction = entry.direction;
    entity.amount = entry.money.toString();
    entity.currency = entry.money.currency;
    entity.balanceBeforeAmount = entry.balanceBefore.toString();
    entity.balanceAfterAmount = entry.balanceAfter.toString();
    entity.createdAt = entry.createdAt;
    return entity;
  }

  toDomain(): WalletLedgerEntry {
    const currency = this.currency.trim();
    const state: LedgerEntryState = {
      id: this.id,
      walletId: this.wallet.id,
      transactionId: this.transaction.id,
      direction: this.direction,
      money: Money.from({ amount: this.amount, currency }),
      balanceBefore: Money.from({ amount: this.balanceBeforeAmount, currency }),
      balanceAfter: Money.from({ amount: this.balanceAfterAmount, currency }),
      createdAt: this.createdAt,
    };
    return WalletLedgerEntry.rehydrate(state);
  }
}
