import { MikroORM } from '@mikro-orm/postgresql';
import { SubmitWagerTransactionUseCase } from '../application/submit-wager-transaction.use-case';
import ormConfig from '../infrastructure/persistence/mikro-orm.config';

async function main(): Promise<void> {
  const serializedRequest = process.argv[2];
  if (serializedRequest === undefined) {
    throw new Error('A serialized wager request argument is required');
  }
  const request = JSON.parse(serializedRequest) as {
    idempotencyKey: string;
    body: unknown;
  };
  const orm = await MikroORM.init(ormConfig);
  try {
    const result = await new SubmitWagerTransactionUseCase(orm.em)
      .execute(request.idempotencyKey, request.body);
    process.stdout.write(JSON.stringify(result));
  } finally {
    await orm.close(true);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(error instanceof Error ? error.message : 'Unknown wager process failure');
  process.exitCode = 1;
});
