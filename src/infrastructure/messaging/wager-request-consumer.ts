import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import {
  InboxPayloadMismatchError,
  InvalidWagerSubmissionError,
} from '../../application/errors';
import {
  SQS_CONSUMER_CLIENT,
  WAGER_CONSUMER_OPTIONS,
  WAGER_REQUEST_DLQ_NAME,
  WAGER_REQUEST_QUEUE_NAME,
} from './sqs.config';
import type { WagerConsumerOptions } from './sqs.config';
import { MetricsService } from '../observability/metrics.service';

const CONSUMER_NAME = 'WagerTransactionRequestedConsumer';

interface WagerRequestEnvelope {
  messageId: string;
  type: 'WagerTransactionRequested';
  occurredAt: string;
  data: Record<string, unknown> & { idempotencyKey: string };
}

@Injectable()
export class WagerRequestConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WagerRequestConsumer.name);
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private queueUrl: string | undefined;
  private dlqQueueUrl: string | undefined;

  constructor(
    private readonly submitWagerTransaction: SubmitWagerTransactionUseCase,
    @Inject(SQS_CONSUMER_CLIENT)
    private readonly sqsClient: SQSClient,
    @Inject(WAGER_CONSUMER_OPTIONS)
    private readonly options: WagerConsumerOptions,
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

  async consumeMessagesOnce(): Promise<void> {
    const response = await this.sqsClient.send(new ReceiveMessageCommand({
      QueueUrl: await this.getQueueUrl(),
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 10,
      VisibilityTimeout: 30,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
    }));
    const messages = response.Messages ?? [];
    await Promise.all(messages.map((message) => this.processMessage(message)));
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
      await this.consumeMessagesOnce();
    } catch (error) {
      this.logger.error(
        JSON.stringify({ event: 'wager_consumer_poll_failed', consumerName: CONSUMER_NAME }),
      );
    }
  }

  private async processMessage(
    message: Message,
  ): Promise<void> {
    const messageId = typeof message.MessageId === 'string'
      ? message.MessageId
      : 'unknown';
    const receiptHandle = typeof message.ReceiptHandle === 'string'
      ? message.ReceiptHandle
      : undefined;
    const body = typeof message.Body === 'string'
      ? message.Body
      : undefined;

    if (!receiptHandle || body === undefined || messageId === 'unknown') {
      this.logger.error(JSON.stringify({
        event: 'wager_consumer_invalid_sqs_delivery',
        consumerName: CONSUMER_NAME,
        messageId,
      }));
      return;
    }

    let envelope: WagerRequestEnvelope;
    try {
      envelope = parseEnvelope(body);
    } catch (error) {
      await this.moveToDlqAndAcknowledge(message, receiptHandle, body, error);
      return;
    }

    try {
      const result = await this.submitWagerTransaction.execute(
        envelope.data.idempotencyKey,
        envelope.data,
        {
          consumerName: CONSUMER_NAME,
          messageId: envelope.messageId,
          payloadHash: createHash('sha256').update(body).digest('hex'),
        },
      );
      if ('type' in result && result.type === 'IDEMPOTENCY_CONFLICT') {
        this.logger.warn(JSON.stringify({
          event: 'wager_consumer_idempotency_conflict',
          consumerName: CONSUMER_NAME,
          messageId: envelope.messageId,
        }));
      }
      if (!('type' in result)) {
        this.logger.log(JSON.stringify({
          event: 'wager_request_processed',
          consumerName: CONSUMER_NAME,
          messageId: envelope.messageId,
          correlationId: envelope.messageId,
          transactionId: result.transactionId,
          providerId: envelope.data.providerId,
          walletId: envelope.data.walletId,
          status: result.status,
        }));
      }
      await this.acknowledge(receiptHandle);
    } catch (error) {
      if (
        error instanceof InvalidWagerSubmissionError
        || error instanceof InboxPayloadMismatchError
      ) {
        await this.moveToDlqAndAcknowledge(message, receiptHandle, body, error);
        return;
      }
      this.logger.error(JSON.stringify({
        event: 'wager_consumer_transient_failure',
        consumerName: CONSUMER_NAME,
        messageId: envelope.messageId,
        correlationId: envelope.messageId,
        externalTransactionId: envelope.data.externalTransactionId,
        providerId: envelope.data.providerId,
        walletId: envelope.data.walletId,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      }));
      this.metrics?.increment('retries_total', { worker: 'sqs_consumer' });
    }
  }

  private async moveToDlqAndAcknowledge(
    message: Message,
    receiptHandle: string,
    body: string,
    reason: unknown,
  ): Promise<void> {
    const messageId = message.MessageId ?? createHash('sha256').update(body).digest('hex');
    try {
      const response = await this.sqsClient.send(new SendMessageCommand({
        QueueUrl: await this.getDlqQueueUrl(),
        MessageBody: JSON.stringify({
          sourceMessageId: messageId,
          reason: reason instanceof Error ? reason.name : 'InvalidMessage',
          originalBody: body,
        }),
        MessageGroupId: message.Attributes?.MessageGroupId ?? `invalid-${messageId}`,
        MessageDeduplicationId: messageId,
      }));
      if (!response.MessageId) {
        throw new Error(`SQS did not confirm dead-letter delivery of ${messageId}`);
      }
      await this.acknowledge(receiptHandle);
      this.metrics?.increment('dlq_messages_total');
      this.logger.warn(JSON.stringify({
        event: 'wager_consumer_message_dead_lettered',
        consumerName: CONSUMER_NAME,
        messageId,
        reason: reason instanceof Error ? reason.name : 'InvalidMessage',
      }));
    } catch (error) {
      this.logger.error(JSON.stringify({
        event: 'wager_consumer_dead_letter_failed',
        consumerName: CONSUMER_NAME,
        messageId,
      }), error instanceof Error ? error.stack : String(error));
    }
  }

  private async acknowledge(receiptHandle: string): Promise<void> {
    await this.sqsClient.send(new DeleteMessageCommand({
      QueueUrl: await this.getQueueUrl(),
      ReceiptHandle: receiptHandle,
    }));
  }

  private async getQueueUrl(): Promise<string> {
    if (this.queueUrl !== undefined) {
      return this.queueUrl;
    }
    if (this.options.queueUrl !== undefined) {
      this.queueUrl = this.options.queueUrl;
      return this.queueUrl;
    }
    const response = await this.sqsClient.send(new GetQueueUrlCommand({
      QueueName: WAGER_REQUEST_QUEUE_NAME,
    }));
    if (!response.QueueUrl) {
      throw new Error(`SQS did not return a URL for queue ${WAGER_REQUEST_QUEUE_NAME}`);
    }
    this.queueUrl = response.QueueUrl;
    return this.queueUrl;
  }

  private async getDlqQueueUrl(): Promise<string> {
    if (this.dlqQueueUrl !== undefined) {
      return this.dlqQueueUrl;
    }
    if (this.options.dlqQueueUrl !== undefined) {
      this.dlqQueueUrl = this.options.dlqQueueUrl;
      return this.dlqQueueUrl;
    }
    const response = await this.sqsClient.send(new GetQueueUrlCommand({
      QueueName: WAGER_REQUEST_DLQ_NAME,
    }));
    if (!response.QueueUrl) {
      throw new Error(`SQS did not return a URL for queue ${WAGER_REQUEST_DLQ_NAME}`);
    }
    this.dlqQueueUrl = response.QueueUrl;
    return this.dlqQueueUrl;
  }
}

function parseEnvelope(body: string): WagerRequestEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InvalidWagerSubmissionError('SQS message body must contain valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidWagerSubmissionError('SQS message body must be an event object');
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.messageId !== 'string'
    || value.messageId.trim().length === 0
    || value.messageId.length > 255
    || value.type !== 'WagerTransactionRequested'
    || typeof value.occurredAt !== 'string'
    || !Number.isFinite(Date.parse(value.occurredAt))
    || typeof value.data !== 'object'
    || value.data === null
    || Array.isArray(value.data)
  ) {
    throw new InvalidWagerSubmissionError('SQS event envelope is invalid');
  }
  const data = value.data as Record<string, unknown>;
  if (
    typeof data.idempotencyKey !== 'string'
    || data.idempotencyKey.trim().length === 0
    || data.idempotencyKey.length > 255
  ) {
    throw new InvalidWagerSubmissionError('SQS event data requires a valid idempotencyKey');
  }
  return {
    messageId: value.messageId,
    type: 'WagerTransactionRequested',
    occurredAt: value.occurredAt,
    data: data as Record<string, unknown> & { idempotencyKey: string },
  };
}
