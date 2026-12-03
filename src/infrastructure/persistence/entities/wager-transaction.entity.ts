import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';
import { FailureCode } from '../../../domain/failure-code';
import { Money } from '../../../domain/money/money';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionState,
  WagerTransactionStatus,
} from '../../../domain/wagering/wager-transaction';
import { InvalidPersistenceMappingError } from '../errors';
import { WalletEntity } from './wallet.entity';

@Entity({ tableName: 'wager_transactions' })
export class WagerTransactionEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ type: 'string', length: 128, fieldName: 'provider_id' })
  providerId!: string;

  @Property({ type: 'string', length: 255, fieldName: 'external_transaction_id' })
  externalTransactionId!: string;

  @Property({ type: 'string', length: 255, fieldName: 'idempotency_key' })
  idempotencyKey!: string;

  @Property({ type: 'string', length: 64, fieldName: 'payload_hash' })
  payloadHash!: string;

  @ManyToOne(() => WalletEntity, {
    fieldName: 'wallet_id',
    deleteRule: 'restrict',
  })
  wallet!: WalletEntity;

  @Property({ type: 'uuid', fieldName: 'player_id' })
  playerId!: string;

  @Property({ type: 'string', length: 255, fieldName: 'round_id' })
  roundId!: string;

  @Property({ type: 'string', length: 255, fieldName: 'game_id' })
  gameId!: string;

  @Property({ type: 'string', length: 32 })
  kind!: WagerTransactionKind;

  @Property({ columnType: 'numeric(19,2)', fieldName: 'amount' })
  amount!: string;

  @Property({ type: 'string', length: 3, columnType: 'char(3)' })
  currency!: string;

  @Property({ type: 'string', length: 32 })
  status!: WagerTransactionStatus;

  @Property({ type: 'string', length: 255, nullable: true, fieldName: 'reference_external_transaction_id' })
  referenceExternalTransactionId: string | null = null;

  @ManyToOne(() => WagerTransactionEntity, {
    fieldName: 'reference_transaction_id',
    nullable: true,
    deleteRule: 'restrict',
  })
  referenceTransaction: WagerTransactionEntity | null = null;

  @Property({ type: 'string', length: 64, nullable: true, fieldName: 'failure_code' })
  failureCode: FailureCode | null = null;

  @Property({ columnType: 'numeric(19,2)', nullable: true, fieldName: 'balance_after' })
  balanceAfterAmount: string | null = null;

  @Property({ type: 'Date', columnType: 'timestamptz' })
  createdAt!: Date;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'processed_at' })
  processedAt: Date | null = null;

  @Property({ type: 'number', fieldName: 'reference_attempts', default: 0 })
  referenceAttempts = 0;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'next_reference_attempt_at' })
  nextReferenceAttemptAt: Date | null = null;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'reference_expires_at' })
  referenceExpiresAt: Date | null = null;

  static fromDomain(
    transaction: WagerTransaction,
    wallet: WalletEntity,
    referenceTransaction: WagerTransactionEntity | null = null,
  ): WagerTransactionEntity {
    if (wallet.id !== transaction.walletId) {
      throw new InvalidPersistenceMappingError('Wager transaction wallet relation does not match');
    }
    if (
      transaction.referenceTransactionId !== undefined
      && referenceTransaction?.id !== transaction.referenceTransactionId
    ) {
      throw new InvalidPersistenceMappingError('Wager transaction reference relation does not match');
    }
    if (
      transaction.referenceTransactionId === undefined
      && referenceTransaction !== null
    ) {
      throw new InvalidPersistenceMappingError('Unexpected reference transaction relation');
    }

    const entity = new WagerTransactionEntity();
    entity.id = transaction.id;
    entity.providerId = transaction.providerId;
    entity.externalTransactionId = transaction.externalTransactionId;
    entity.idempotencyKey = transaction.idempotencyKey;
    entity.payloadHash = transaction.payloadHash;
    entity.wallet = wallet;
    entity.playerId = transaction.playerId;
    entity.roundId = transaction.roundId;
    entity.gameId = transaction.gameId;
    entity.kind = transaction.kind;
    entity.amount = transaction.money.toString();
    entity.currency = transaction.money.currency;
    entity.status = transaction.status;
    entity.referenceExternalTransactionId = transaction.referenceExternalTransactionId ?? null;
    entity.referenceTransaction = referenceTransaction;
    entity.failureCode = transaction.failureCode ?? null;
    entity.balanceAfterAmount = null;
    entity.createdAt = transaction.createdAt;
    entity.processedAt = transaction.processedAt ?? null;
    entity.referenceAttempts = transaction.referenceAttempts;
    entity.nextReferenceAttemptAt = transaction.nextReferenceAttemptAt ?? null;
    entity.referenceExpiresAt = transaction.referenceExpiresAt ?? null;
    return entity;
  }

  toDomain(): WagerTransaction {
    const state: WagerTransactionState = {
      id: this.id,
      providerId: this.providerId,
      externalTransactionId: this.externalTransactionId,
      idempotencyKey: this.idempotencyKey,
      payloadHash: this.payloadHash,
      walletId: this.wallet.id,
      playerId: this.playerId,
      roundId: this.roundId,
      gameId: this.gameId,
      kind: this.kind,
      money: Money.from({ amount: this.amount, currency: this.currency.trim() }),
      createdAt: this.createdAt,
      status: this.status,
      referenceAttempts: this.referenceAttempts,
      ...(this.referenceExternalTransactionId === null
        ? {}
        : { referenceExternalTransactionId: this.referenceExternalTransactionId }),
      ...(this.referenceTransaction === null
        ? {}
        : { referenceTransactionId: this.referenceTransaction.id }),
      ...(this.failureCode === null ? {} : { failureCode: this.failureCode }),
      ...(this.processedAt === null ? {} : { processedAt: this.processedAt }),
      ...(this.nextReferenceAttemptAt === null
        ? {}
        : { nextReferenceAttemptAt: this.nextReferenceAttemptAt }),
      ...(this.referenceExpiresAt === null
        ? {}
        : { referenceExpiresAt: this.referenceExpiresAt }),
    };
    return WagerTransaction.rehydrate(state);
  }
}
