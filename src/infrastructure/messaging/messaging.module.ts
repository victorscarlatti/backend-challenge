import { Module } from '@nestjs/common';
import { ApplicationModule } from '../../application/application.module';
import {
  createOutboxPublisherOptions,
  createSqsClient,
  createWagerConsumerOptions,
  OUTBOX_PUBLISHER_OPTIONS,
  SQS_CLIENT,
  SQS_CONSUMER_CLIENT,
  WAGER_CONSUMER_OPTIONS,
} from './sqs.config';
import { OutboxPublisher } from './outbox-publisher';
import { WagerRequestConsumer } from './wager-request-consumer';
import { PendingReferenceRetryWorker } from './pending-reference-retry-worker';

@Module({
  imports: [ApplicationModule],
  providers: [
    { provide: SQS_CLIENT, useFactory: createSqsClient },
    { provide: SQS_CONSUMER_CLIENT, useFactory: createSqsClient },
    { provide: OUTBOX_PUBLISHER_OPTIONS, useFactory: createOutboxPublisherOptions },
    { provide: WAGER_CONSUMER_OPTIONS, useFactory: createWagerConsumerOptions },
    OutboxPublisher,
    WagerRequestConsumer,
    PendingReferenceRetryWorker,
  ],
  exports: [SQS_CLIENT, OutboxPublisher, WagerRequestConsumer, PendingReferenceRetryWorker],
})
export class MessagingModule {}
