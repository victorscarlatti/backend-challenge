import { Entity, PrimaryKey, Property } from '@mikro-orm/core';
import { InboxMessage, InboxMessageState } from '../../../domain/messaging/inbox-message';

@Entity({ tableName: 'inbox_messages' })
export class InboxMessageEntity {
  @PrimaryKey({ type: 'string', length: 128, fieldName: 'consumer_name' })
  consumerName!: string;

  @PrimaryKey({ type: 'string', length: 255, fieldName: 'message_id' })
  messageId!: string;

  @Property({ type: 'string', length: 64, fieldName: 'payload_hash' })
  payloadHash!: string;

  @Property({ type: 'Date', columnType: 'timestamptz', fieldName: 'received_at' })
  receivedAt!: Date;

  @Property({ type: 'Date', columnType: 'timestamptz', nullable: true, fieldName: 'processed_at' })
  processedAt: Date | null = null;

  static fromDomain(message: InboxMessage): InboxMessageEntity {
    const entity = new InboxMessageEntity();
    entity.consumerName = message.consumerName;
    entity.messageId = message.messageId;
    entity.payloadHash = message.payloadHash;
    entity.receivedAt = message.receivedAt;
    entity.processedAt = message.processedAt ?? null;
    return entity;
  }

  toDomain(): InboxMessage {
    const state: InboxMessageState = {
      messageId: this.messageId,
      consumerName: this.consumerName,
      payloadHash: this.payloadHash,
      receivedAt: this.receivedAt,
      ...(this.processedAt === null ? {} : { processedAt: this.processedAt }),
    };
    return InboxMessage.rehydrate(state);
  }
}
