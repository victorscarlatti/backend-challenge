import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createHash, randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { CreateWalletUseCase, GetWalletUseCase } from '../../application/wallet-use-cases';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { LedgerDirection } from '../../domain/wallet/wallet-ledger-entry';
import {
  InboxMessageEntity,
  WalletLedgerEntryEntity,
} from '../persistence/entities';
import ormConfig from '../persistence/mikro-orm.config';
import { WagerRequestConsumer } from './wager-request-consumer';
import type { WagerConsumerOptions } from './sqs.config';

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1'
  && process.env.RUN_SQS_INTEGRATION === '1';
const integrationTest = enabled ? test : test.skip;
const consumerName = 'WagerTransactionRequestedConsumer';

interface QueueFixture {
  queueUrl: string;
  dlqUrl: string;
  producer: SQSClient;
  consumerClient: SQSClient;
}

describe('WagerRequestConsumer with PostgreSQL and LocalStack', () => {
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
        await queue.producer.send(new DeleteQueueCommand({ QueueUrl: queue.queueUrl }));
        await queue.producer.send(new DeleteQueueCommand({ QueueUrl: queue.dlqUrl }));
      } finally {
        queue.producer.destroy();
        queue.consumerClient.destroy();
      }
    }
    await orm?.close(true);
  });

  integrationTest(
    'redelivery after a simulated post-commit crash is deduplicated by Inbox',
    async () => {
      const database = requireOrm(orm);
      const queue = await createQueueFixture();
      const playerId = randomUUID();
      const wallet = await new CreateWalletUseCase(database.em).execute({
        playerId,
        initialBalance: { amount: '100.00', currency: 'USD' },
      });
      if ('type' in wallet) {
        throw new Error('A new test wallet unexpectedly conflicted');
      }

      const messageId = randomUUID();
      const idempotencyKey = `sqs-inbox:${randomUUID()}`;
      const eventBody = JSON.stringify({
        messageId,
        type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(),
        data: {
          providerId: 'sqs-integration-test',
          externalTransactionId: `bet-${randomUUID()}`,
          idempotencyKey,
          playerId,
          walletId: wallet.id,
          roundId: 'inbox-crash-test',
          gameId: 'integration-game',
          kind: 'BET',
          money: { amount: '10.00', currency: 'USD' },
        },
      });
      await queue.producer.send(new SendMessageCommand({
        QueueUrl: queue.queueUrl,
        MessageBody: eventBody,
        MessageGroupId: wallet.id,
        MessageDeduplicationId: `initial:${messageId}`,
      }));

      const received = await queue.producer.send(new ReceiveMessageCommand({
        QueueUrl: queue.queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 2,
      }));
      const delivery = received.Messages?.[0];
      if (!delivery?.ReceiptHandle) {
        throw new Error('Expected to receive the test wager before simulating the crash');
      }

      const body = JSON.parse(eventBody) as {
        messageId: string;
        data: Record<string, unknown> & { idempotencyKey: string };
      };
      const committed = await new SubmitWagerTransactionUseCase(database.em).execute(
        body.data.idempotencyKey,
        body.data,
        {
          consumerName,
          messageId: body.messageId,
          payloadHash: createHash('sha256').update(eventBody).digest('hex'),
        },
      );
      expect('type' in committed).toBe(false);
      if ('type' in committed) {
        throw new Error('The first delivery should have committed the wager');
      }
      expect(committed.status).toBe(WagerTransactionStatus.PROCESSED);

      await queue.producer.send(new ChangeMessageVisibilityCommand({
        QueueUrl: queue.queueUrl,
        ReceiptHandle: delivery.ReceiptHandle,
        VisibilityTimeout: 0,
      }));

      const submit = new SubmitWagerTransactionUseCase(database.em.fork());
      const consumer = new WagerRequestConsumer(
        submit,
        queue.consumerClient,
        consumerOptions(queue),
      );
      await consumer.consumeMessagesOnce();

      const verificationEm = database.em.fork();
      const inboxRow = await verificationEm.findOne(InboxMessageEntity, {
        consumerName,
        messageId,
      });
      expect(inboxRow?.processedAt).toBeInstanceOf(Date);
      const debitEntries = await verificationEm.count(WalletLedgerEntryEntity, {
        wallet: wallet.id,
        direction: LedgerDirection.DEBIT,
      });
      expect(debitEntries).toBe(1);
      const currentWallet = await new GetWalletUseCase(verificationEm).execute(wallet.id);
      expect(currentWallet?.balance.toJSON()).toEqual({ amount: '90.00', currency: 'USD' });

      const remaining = await queue.producer.send(new ReceiveMessageCommand({
        QueueUrl: queue.queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 1,
      }));
      expect(remaining.Messages ?? []).toHaveLength(0);
    },
  );

  integrationTest('permanently invalid messages are forwarded to the FIFO DLQ', async () => {
    const database = requireOrm(orm);
    const queue = await createQueueFixture();
    const invalidBody = '{"type":';
    await queue.producer.send(new SendMessageCommand({
      QueueUrl: queue.queueUrl,
      MessageBody: invalidBody,
      MessageGroupId: 'invalid-message-group',
      MessageDeduplicationId: randomUUID(),
    }));

    const consumer = new WagerRequestConsumer(
      new SubmitWagerTransactionUseCase(database.em.fork()),
      queue.consumerClient,
      consumerOptions(queue),
    );
    await consumer.consumeMessagesOnce();

    const deadLetters = await queue.producer.send(new ReceiveMessageCommand({
      QueueUrl: queue.dlqUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 2,
    }));
    expect(deadLetters.Messages).toHaveLength(1);
    const deadLetterBody = JSON.parse(deadLetters.Messages?.[0]?.Body ?? '{}') as {
      originalBody?: string;
      reason?: string;
    };
    expect(deadLetterBody.originalBody).toBe(invalidBody);
    expect(deadLetterBody.reason).toBe('InvalidWagerSubmissionError');

    const sourceQueue = await queue.producer.send(new ReceiveMessageCommand({
      QueueUrl: queue.queueUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 1,
    }));
    expect(sourceQueue.Messages ?? []).toHaveLength(0);
  });

  async function createQueueFixture(): Promise<QueueFixture> {
    const clientConfig = {
      region: process.env.AWS_REGION ?? 'us-east-1',
      endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    };
    const producer = new SQSClient(clientConfig);
    const consumerClient = new SQSClient(clientConfig);
    const [queueResponse, dlqResponse] = await Promise.all([
      producer.send(new CreateQueueCommand({
        QueueName: `wager-request-test-${randomUUID()}.fifo`,
        Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
      })),
      producer.send(new CreateQueueCommand({
        QueueName: `wager-request-dlq-test-${randomUUID()}.fifo`,
        Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
      })),
    ]);
    if (!queueResponse.QueueUrl || !dlqResponse.QueueUrl) {
      producer.destroy();
      consumerClient.destroy();
      throw new Error('LocalStack did not return URLs for the test queues');
    }
    const fixture = {
      queueUrl: queueResponse.QueueUrl,
      dlqUrl: dlqResponse.QueueUrl,
      producer,
      consumerClient,
    };
    queues.push(fixture);
    return fixture;
  }

  function consumerOptions(queue: QueueFixture): WagerConsumerOptions {
    return {
      queueUrl: queue.queueUrl,
      dlqQueueUrl: queue.dlqUrl,
      pollIntervalMs: 1_000,
    };
  }
});

function requireOrm(orm: MikroORM | undefined): MikroORM {
  if (!orm) {
    throw new Error('PostgreSQL/LocalStack integration tests require initialized services');
  }
  return orm;
}
