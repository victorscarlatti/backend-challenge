import { SQSClient } from '@aws-sdk/client-sqs';

export const SQS_CLIENT = Symbol('SQS_CLIENT');
export const SQS_CONSUMER_CLIENT = Symbol('SQS_CONSUMER_CLIENT');
export const OUTBOX_PUBLISHER_OPTIONS = Symbol('OUTBOX_PUBLISHER_OPTIONS');
export const WAGER_CONSUMER_OPTIONS = Symbol('WAGER_CONSUMER_OPTIONS');
export const OUTBOX_QUEUE_NAME = 'wager-transactions.fifo';
export const WAGER_REQUEST_QUEUE_NAME = 'wager-requests.fifo';
export const WAGER_REQUEST_DLQ_NAME = 'wager-requests-dlq.fifo';

export interface OutboxPublisherOptions {
  queueUrl?: string;
  batchSize: number;
  pollIntervalMs: number;
}

export interface WagerConsumerOptions {
  queueUrl?: string;
  dlqQueueUrl?: string;
  pollIntervalMs: number;
}

export function createSqsClient(): SQSClient {
  const endpoint = process.env.SQS_ENDPOINT;
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  const config = {
    region: process.env.AWS_REGION ?? 'us-east-1',
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(accessKeyId !== undefined && secretAccessKey !== undefined
      ? { credentials: { accessKeyId, secretAccessKey } }
      : endpoint === undefined
        ? {}
        : { credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }),
  };
  return new SQSClient(config);
}

export function createOutboxPublisherOptions(): OutboxPublisherOptions {
  const interval = parsePositiveInteger(process.env.OUTBOX_POLL_INTERVAL_MS, 1_000);
  const batchSize = parsePositiveInteger(process.env.OUTBOX_BATCH_SIZE, 10);
  const queueUrl = process.env.OUTBOX_QUEUE_URL;
  return {
    ...(queueUrl === undefined ? {} : { queueUrl }),
    batchSize: Math.min(batchSize, 100),
    pollIntervalMs: interval,
  };
}

export function createWagerConsumerOptions(): WagerConsumerOptions {
  const queueUrl = process.env.WAGER_REQUEST_QUEUE_URL;
  const dlqQueueUrl = process.env.WAGER_REQUEST_DLQ_URL;
  return {
    ...(queueUrl === undefined ? {} : { queueUrl }),
    ...(dlqQueueUrl === undefined ? {} : { dlqQueueUrl }),
    pollIntervalMs: parsePositiveInteger(process.env.SQS_CONSUMER_POLL_INTERVAL_MS, 1_000),
  };
}

function parsePositiveInteger(value: string | undefined, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`Expected a positive integer environment value, got "${value}"`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Environment value "${value}" exceeds the safe integer range`);
  }
  return parsed;
}
