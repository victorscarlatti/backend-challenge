import { ListQueuesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { EntityManager } from '@mikro-orm/core';
import {
  Controller,
  Get,
  Inject,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SQS_CLIENT } from '../../infrastructure/messaging/sqs.config';

@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
    @Inject(SQS_CLIENT)
    private readonly sqsClient: SQSClient,
  ) { }

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<{ status: 'ok'; checks: { postgres: 'ok'; sqs: 'ok' } }> {
    const checks = await Promise.allSettled([
      this.entityManager.getConnection().execute('SELECT 1'),
      this.sqsClient.send(new ListQueuesCommand({ MaxResults: 1 })),
    ]);
    const postgresReady = checks[0]?.status === 'fulfilled';
    const sqsReady = checks[1]?.status === 'fulfilled';
    if (!postgresReady || !sqsReady) {
      this.logger.error(JSON.stringify({
        event: 'readiness_check_failed',
        postgres: postgresReady ? 'ok' : 'unavailable',
        sqs: sqsReady ? 'ok' : 'unavailable',
      }));
      throw new ServiceUnavailableException({
        status: 'unavailable',
        checks: {
          postgres: postgresReady ? 'ok' : 'unavailable',
          sqs: sqsReady ? 'ok' : 'unavailable',
        },
      });
    }
    return { status: 'ok', checks: { postgres: 'ok', sqs: 'ok' } };
  }
}
