import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';
import { OutboxMessage, OutboxMessageState } from '../../../domain/messaging/outbox-message';
import { InvalidPersistenceMappingError } from '../errors';
import { WalletEntity } from './wallet.entity';
import { WagerTransactionEntity } from './wager-transaction.entity';

export type OutboxAggregateReference =
  | { type: 'wallet'; entity: WalletEntity }
  | { type: 'wagerTransaction'; entity: WagerTransactionEntity };

@Entity({ tableName: 'outbox_messages' })
export class OutboxMessageEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ type: 'uuid', fieldName: 'aggregate_id' })
  aggregateId!: string;

  @ManyToOne(() => WalletEntity, {
    fieldName: 'wallet_aggregate_id',
    nullable: true,
    deleteRule: 'restrict',
  })
  walletAggregate: WalletEntity | null = null;

  @ManyToOne(() => WagerTransactionEntity, {
    fieldName: 'wager_transaction_aggregate_id',
    nullable: true,
    deleteRule: 'restrict',
  })
  wagerTransactionAggregate: WagerTransactionEntity | null = null;

  @Property({ type: 'string', length: 128, fieldName: 'event_type' })
  eventType!: string;

  @Property({ type: 'json', columnType: 'jsonb' })
  payload!: Readonly<Record<string, unknown>>;

  @Property({ type: 'Date', columnType: 'timestamptz', fieldName: 'occurred_at' })
  occurredAt!: Date;

  @Property({ type: 'number' })
  attempts!: number;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'next_attempt_at' })
  nextAttemptAt: Date | null = null;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'published_at' })
  publishedAt: Date | null = null;

  static fromDomain(
    message: OutboxMessage,
    aggregate: OutboxAggregateReference,
  ): OutboxMessageEntity {
    if (aggregate.entity.id !== message.aggregateId) {
      throw new InvalidPersistenceMappingError('Outbox aggregate relation does not match');
    }

    const entity = new OutboxMessageEntity();
    entity.id = message.id;
    entity.aggregateId = message.aggregateId;
    entity.eventType = message.eventType;
    entity.payload = message.payload;
    entity.occurredAt = message.occurredAt;
    entity.attempts = message.attempts;
    entity.nextAttemptAt = message.nextAttemptAt ?? null;
    entity.publishedAt = message.publishedAt ?? null;
    if (aggregate.type === 'wallet') {
      entity.walletAggregate = aggregate.entity;
    } else {
      entity.wagerTransactionAggregate = aggregate.entity;
    }
    return entity;
  }

  toDomain(): OutboxMessage {
    const walletId = this.walletAggregate?.id;
    const wagerTransactionId = this.wagerTransactionAggregate?.id;
    if ((walletId === undefined) === (wagerTransactionId === undefined)) {
      throw new InvalidPersistenceMappingError('Outbox message must reference exactly one aggregate');
    }
    const actualAggregateId = walletId ?? wagerTransactionId;
    if (actualAggregateId !== this.aggregateId) {
      throw new InvalidPersistenceMappingError('Outbox aggregate id does not match its relation');
    }

    const state: OutboxMessageState = {
      id: this.id,
      aggregateId: this.aggregateId,
      eventType: this.eventType,
      payload: this.payload,
      occurredAt: this.occurredAt,
      attempts: this.attempts,
      ...(this.nextAttemptAt === null ? {} : { nextAttemptAt: this.nextAttemptAt }),
      ...(this.publishedAt === null ? {} : { publishedAt: this.publishedAt }),
    };
    return OutboxMessage.rehydrate(state);
  }
}
