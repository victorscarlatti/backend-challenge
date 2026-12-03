import { Entity, PrimaryKey, Property } from '@mikro-orm/core';
import { Money } from '../../../domain/money/money';
import { Wallet } from '../../../domain/wallet/wallet';

@Entity({ tableName: 'wallets' })
export class WalletEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ type: 'uuid', fieldName: 'player_id' })
  playerId!: string;

  @Property({ columnType: 'numeric(19,2)', fieldName: 'balance' })
  balanceAmount!: string;

  @Property({ type: 'string', length: 3, columnType: 'char(3)' })
  currency!: string;

  @Property({ type: 'number' })
  version!: number;

  @Property({ type: Date, columnType: 'timestamptz', fieldName: 'created_at' })
  createdAt!: Date;

  @Property({ type: Date, columnType: 'timestamptz', fieldName: 'updated_at' })
  updatedAt!: Date;

  static fromDomain(wallet: Wallet): WalletEntity {
    const entity = new WalletEntity();
    entity.id = wallet.id;
    entity.playerId = wallet.playerId;
    entity.balanceAmount = wallet.balance.toString();
    entity.currency = wallet.currency;
    entity.version = wallet.version;
    entity.createdAt = wallet.createdAt;
    entity.updatedAt = wallet.updatedAt;
    return entity;
  }

  toDomain(): Wallet {
    return Wallet.rehydrate({
      id: this.id,
      playerId: this.playerId,
      currency: this.currency.trim(),
      balance: Money.from({
        amount: this.balanceAmount,
        currency: this.currency.trim(),
      }),
      version: this.version,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    });
  }
}
