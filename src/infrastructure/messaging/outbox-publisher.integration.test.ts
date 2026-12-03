import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { CreateWalletUseCase } from '../../application/wallet-use-cases';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { OutboxMessageEntity } from '../persistence/entities/outbox-message.entity';
import ormConfig from '../persistence/mikro-orm.config';
import { OutboxPublisher } from './outbox-publisher';
import type { OutboxPublisherOptions } from './sqs.config';

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1'
  && process.env.RUN_SQS_INTEGRATION === '1';
const integrationTest = enabled ? test : test.skip;

interface QueueFixture {
  queueUrl: string;
  client: SQSClient;
}

describe('OutboxPublisher with PostgreSQL and LocalStack', () => {
  let orm: MikroORM | undefined;
  const queues: QueueFixture[] = [];

  beforeAll(async () => {
    if (!enabled) {
      return;
    }
    orm = await MikroORM.init(ormConfig);
    await orm.getMigrator().up();
  });

  afterAll(async () => {
    for (const queue of queues) {
      try {
        await queue.client.send(new DeleteQueueCommand({ QueueUrl: queue.queueUrl }));
      } finally {
        queue.client.destroy();
      }
    }
    await orm?.close(true);
  });

  integrationTest(
    'two publishers publish each locked outbox message once',
    async () => {
      const database = requireOrm(orm);
      const transactionIds = await createRejectedWagers(database, 3);
      const outboxEm = database.em.fork();
      const outboxRows = await outboxEm.find(OutboxMessageEntity, {
        aggregateId: { $in: transactionIds },
      });
      const expectedMessageIds = new Set(outboxRows.map(({ id }) => id));
      expect(expectedMessageIds.size).toBe(3);

      const queue = await createQueueFixture();
      const options = createTestOptions(queue.queueUrl);
      const publishers = [
        new OutboxPublisher(database.em.fork(), queue.client, options),
        new OutboxPublisher(database.em.fork(), queue.client, options),
      ];
      const sentCounts = await Promise.all(
        publishers.map((publisher) => publisher.publishPendingBatch()),
      );
      expect(sentCounts.reduce((sum, count) => sum + count, 0))
        .toBeGreaterThanOrEqual(expectedMessageIds.size);

      const receivedIds = await collectMessageIds(queue.client, queue.queueUrl);
      for (const messageId of expectedMessageIds) {
        expect(receivedIds.filter((receivedId) => receivedId === messageId)).toHaveLength(1);
      }

      outboxEm.clear();
      const publishedRows = await outboxEm.find(OutboxMessageEntity, {
        id: { $in: [...expectedMessageIds] },
      });
      expect(publishedRows.every((row) => row.publishedAt !== null)).toBe(true);
    },
  );

  integrationTest(
    'another publisher recovers a due message left unlocked by a crashed transaction',
    async () => {
      const database = requireOrm(orm);
      const [transactionId] = await createRejectedWagers(database, 1);
      if (!transactionId) {
        throw new Error('Expected to create a wager transaction');
      }
      const outboxEm = database.em.fork();
      const outboxRow = await outboxEm.findOne(OutboxMessageEntity, {
        aggregateId: transactionId,
      });
      if (!outboxRow) {
        throw new Error('Expected the wager rejection event to be written to the outbox');
      }

      try {
        await database.em.fork().transactional(async (em) => {
          await em.getConnection().execute(
            'SELECT id FROM outbox_messages WHERE id = ? FOR UPDATE',
            [outboxRow.id],
            'all',
            em.getTransactionContext(),
          );
          throw new Error('Simulated publisher crash before sending');
        });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Simulated publisher crash before sending') {
          throw error;
        }
      }

      outboxEm.clear();
      const leftUnpublished = await outboxEm.findOne(OutboxMessageEntity, { id: outboxRow.id });
      expect(leftUnpublished?.publishedAt).toBeNull();

      const queue = await createQueueFixture();
      const recoveringPublisher = new OutboxPublisher(
        database.em.fork(),
        queue.client,
        createTestOptions(queue.queueUrl),
      );
      await recoveringPublisher.publishPendingBatch();

      const receivedIds = await collectMessageIds(queue.client, queue.queueUrl);
      expect(receivedIds.filter((messageId) => messageId === outboxRow.id)).toHaveLength(1);
      outboxEm.clear();
      const published = await outboxEm.findOne(OutboxMessageEntity, { id: outboxRow.id });
      expect(published?.publishedAt).toBeInstanceOf(Date);
    },
  );

  integrationTest('a failed SQS send persists exponential retry state', async () => {
    const database = requireOrm(orm);
    const [transactionId] = await createRejectedWagers(database, 1);
    if (!transactionId) {
      throw new Error('Expected to create a wager transaction');
    }
    const outboxEm = database.em.fork();
    const outboxRow = await outboxEm.findOne(OutboxMessageEntity, {
      aggregateId: transactionId,
    });
    if (!outboxRow) {
      throw new Error('Expected the wager rejection event to be written to the outbox');
    }

    const endpoint = process.env.SQS_ENDPOINT ?? 'http://localhost:4566';
    const client = new SQSClient({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
    try {
      const publisher = new OutboxPublisher(
        database.em.fork(),
        client,
        {
          queueUrl: `${endpoint}/000000000000/no-such-outbox-queue-${randomUUID()}.fifo`,
          batchSize: 1_000,
          pollIntervalMs: 1_000,
        },
      );
      const beforeAttempt = Date.now();
      expect(await publisher.publishPendingBatch()).toBe(0);

      outboxEm.clear();
      const retryingRow = await outboxEm.findOne(OutboxMessageEntity, { id: outboxRow.id });
      expect(retryingRow?.publishedAt).toBeNull();
      expect(retryingRow?.attempts).toBe(1);
      expect(retryingRow?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(beforeAttempt + 1_000);
    } finally {
      client.destroy();
    }
  });

  async function createQueueFixture(): Promise<QueueFixture> {
    const client = new SQSClient({
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });
    const response = await client.send(new CreateQueueCommand({
      QueueName: `outbox-test-${randomUUID()}.fifo`,
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
      },
    }));
    if (!response.QueueUrl) {
      client.destroy();
      throw new Error('LocalStack did not return a URL for the test FIFO queue');
    }
    const fixture = { queueUrl: response.QueueUrl, client };
    queues.push(fixture);
    return fixture;
  }

  function createTestOptions(queueUrl: string): OutboxPublisherOptions {
    return { queueUrl, batchSize: 1_000, pollIntervalMs: 1_000 };
  }

  async function collectMessageIds(client: SQSClient, queueUrl: string): Promise<string[]> {
    const messageIds: string[] = [];
    const deadline = Date.now() + 10_000;
    let emptyPolls = 0;

    while (Date.now() < deadline && emptyPolls < 2) {
      const response = await client.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
      }));
      const messages = response.Messages ?? [];
      if (messages.length === 0) {
        emptyPolls += 1;
        continue;
      }
      emptyPolls = 0;
      for (const message of messages) {
        if (message.Body === undefined || message.ReceiptHandle === undefined) {
          throw new Error('Received an SQS message without a body or receipt handle');
        }
        const payload = JSON.parse(message.Body) as { eventId?: unknown };
        if (typeof payload.eventId !== 'string') {
          throw new Error('Received an outbox event without an eventId');
        }
        messageIds.push(payload.eventId);
        await client.send(new DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: message.ReceiptHandle,
        }));
      }
    }
    return messageIds;
  }
});

async function createRejectedWagers(database: MikroORM, count: number): Promise<string[]> {
  const createWallet = new CreateWalletUseCase(database.em);
  const submitWager = new SubmitWagerTransactionUseCase(database.em);
  const transactionIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const playerId = randomUUID();
    const wallet = await createWallet.execute({
      playerId,
      initialBalance: { amount: '0.00', currency: 'USD' },
    });
    if ('type' in wallet) {
      throw new Error('A new test wallet unexpectedly conflicted');
    }
    const result = await submitWager.execute(`outbox-test:${randomUUID()}`, {
      providerId: 'outbox-integration-test',
      externalTransactionId: `bet-${randomUUID()}`,
      playerId,
      walletId: wallet.id,
      roundId: 'outbox-test-round',
      gameId: 'outbox-test-game',
      kind: 'BET',
      money: { amount: '1.00', currency: 'USD' },
    });
    if ('type' in result || result.status !== WagerTransactionStatus.REJECTED) {
      throw new Error('Expected an insufficient-funds wager rejection for outbox fixture');
    }
    transactionIds.push(result.transactionId);
  }
  return transactionIds;
}

function requireOrm(orm: MikroORM | undefined): MikroORM {
  if (!orm) {
    throw new Error('PostgreSQL/SQS integration tests require initialized services');
  }
  return orm;
}
