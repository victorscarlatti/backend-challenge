import {
  GetQueueUrlCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/core';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { MetricsService } from '../observability/metrics.service';
import { OutboxMessageEntity } from '../persistence/entities/outbox-message.entity';
import {
  OUTBOX_PUBLISHER_OPTIONS,
  OUTBOX_QUEUE_NAME,
  SQS_CLIENT,
} from './sqs.config';
import type { OutboxPublisherOptions } from './sqs.config';

interface OutboxIdRow {
  id: string;
}

@Injectable()
export class OutboxPublisher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxPublisher.name);
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private resolvedQueueUrl: string | undefined;

  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
    @Inject(SQS_CLIENT)
    private readonly sqsClient: SQSClient,
    @Inject(OUTBOX_PUBLISHER_OPTIONS)
    private readonly options: OutboxPublisherOptions,
    @Optional()
    private readonly metrics?: MetricsService,
  ) { }

  onModuleInit(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
    this.sqsClient.destroy();
  }

  async publishPendingBatch(): Promise<number> {
    const queueUrl = await this.getQueueUrl();
    return this.entityManager.transactional(async (em) => {
      const selectedRows = await em.getConnection().execute(
        `SELECT id
        FROM outbox_messages
        WHERE published_at IS NULL
          AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        ORDER BY occurred_at ASC, id ASC
        LIMIT ?
        FOR UPDATE SKIP LOCKED`,
        [this.options.batchSize],
        'all',
        em.getTransactionContext(),
      ) as OutboxIdRow[];

      const lagRows = await em.getConnection().execute(
        `SELECT COALESCE(
          EXTRACT(EPOCH FROM (now() - MIN(occurred_at))) * 1000,
          0
        )::double precision AS lag_ms
        FROM outbox_messages
        WHERE published_at IS NULL`,
        [],
        'all',
        em.getTransactionContext(),
      ) as Array<{ lag_ms: number | string }>;
      const lag = lagRows[0]?.lag_ms;
      if (lag === undefined || !Number.isFinite(Number(lag))) {
        throw new Error('PostgreSQL returned an invalid outbox lag value');
      }
      this.metrics?.setGauge('outbox_oldest_pending_lag_ms', Number(lag));
      if (selectedRows.length === 0) {
        return 0;
      }

      const entities = await em.find(
        OutboxMessageEntity,
        { id: { $in: selectedRows.map(({ id }) => id) } },
        { populate: ['walletAggregate', 'wagerTransactionAggregate'] },
      );
      const entitiesById = new Map(entities.map((entity) => [entity.id, entity]));
      let publishedCount = 0;

      for (const { id } of selectedRows) {
        const entity = entitiesById.get(id);
        if (!entity) {
          throw new Error(`Locked outbox message ${id} could not be loaded`);
        }
        const message = entity.toDomain();
        try {
          const sendResponse = await this.sqsClient.send(new SendMessageCommand({
            QueueUrl: queueUrl,
            MessageBody: JSON.stringify(message.payload),
            MessageGroupId: message.aggregateId,
            MessageDeduplicationId: message.id,
          }));
          if (!sendResponse.MessageId) {
            throw new Error(`SQS did not confirm delivery of outbox message ${message.id}`);
          }
          const publishedAt = new Date();
          message.markPublished(publishedAt);
          entity.publishedAt = publishedAt;
          this.metrics?.observe(
            'outbox_publish_lag_ms',
            Math.max(0, publishedAt.getTime() - message.occurredAt.getTime()),
          );
          publishedCount += 1;
        } catch (error) {
          const retryAt = new Date();
          message.scheduleRetry(retryAt);
          entity.attempts = message.attempts;
          entity.nextAttemptAt = message.nextAttemptAt ?? null;
          this.metrics?.increment('retries_total', { worker: 'outbox_publisher' });
          this.logger.error(JSON.stringify({
            event: 'outbox_publish_failed',
            messageId: message.id,
            correlationId: payloadString(message.payload, 'correlationId'),
            transactionId: payloadString(messageData(message.payload), 'transactionId'),
            walletId: payloadString(messageData(message.payload), 'walletId'),
            providerId: payloadString(messageData(message.payload), 'providerId'),
            retryAt: entity.nextAttemptAt?.toISOString() ?? null,
            errorType: error instanceof Error ? error.name : 'UnknownError',
          }));
        }
      }

      await em.flush();
      return publishedCount;
    });
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.pollOnce();
      void this.inFlight.finally(() => {
        this.inFlight = undefined;
        this.schedule(this.options.pollIntervalMs);
      });
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    try {
      await this.publishPendingBatch();
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'outbox_publisher_poll_failed',
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }

  }

  private async getQueueUrl(): Promise<string> {
    if (this.resolvedQueueUrl !== undefined) {
      return this.resolvedQueueUrl;
    }
    if (this.options.queueUrl !== undefined) {
      this.resolvedQueueUrl = this.options.queueUrl;
      return this.resolvedQueueUrl;
    }
    const response = await this.sqsClient.send(new GetQueueUrlCommand({
      QueueName: OUTBOX_QUEUE_NAME,
    }));
    if (!response.QueueUrl) {
      throw new Error(`SQS did not return a URL for queue ${OUTBOX_QUEUE_NAME}`);
    }
    this.resolvedQueueUrl = response.QueueUrl;
    return this.resolvedQueueUrl;
  }
}

function messageData(payload: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const data = payload.data;
  return typeof data === 'object' && data !== null && !Array.isArray(data)
    ? data as Readonly<Record<string, unknown>>
    : {};
}

function payloadString(
  payload: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}
