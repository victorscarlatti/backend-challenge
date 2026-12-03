import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Body,
  Headers,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InvalidWagerSubmissionError } from '../../application/errors';
import { isDatabaseUnavailable } from '../../application/database-errors';
import {
  GetWagerTransactionUseCase,
} from '../../application/wallet-use-cases';
import { SubmitWagerTransactionUseCase } from '../../application/submit-wager-transaction.use-case';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { serializeTransaction } from './wagering-serializer';

@Controller('wagering')
export class WageringController {
  constructor(
    private readonly submitWagerTransaction: SubmitWagerTransactionUseCase,
    private readonly getWagerTransaction: GetWagerTransactionUseCase,
  ) { }

  @Post('transactions')
  @HttpCode(HttpStatus.OK)
  async submit(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (idempotencyKey === undefined) {
      throw new BadRequestException({ message: 'Idempotency-Key header is required' });
    }

    try {
      const result = await this.submitWagerTransaction.execute(idempotencyKey, body);
      if ('type' in result && result.type === 'IDEMPOTENCY_CONFLICT') {
        throw new ConflictException({ message: 'Idempotency key was already used with a different payload' });
      }
      if ('type' in result) {
        throw new Error(`Unexpected submission result: ${result.type}`);
      }

      switch (result.status) {
        case WagerTransactionStatus.PROCESSED:
          return result;
        case WagerTransactionStatus.PENDING:
        case WagerTransactionStatus.PENDING_REFERENCE:
          throw new HttpException(result, HttpStatus.ACCEPTED);
        case WagerTransactionStatus.REJECTED:
          throw new UnprocessableEntityException(result);
        case WagerTransactionStatus.FAILED:
          throw new ServiceUnavailableException(result);
      }
    } catch (error) {
      if (error instanceof InvalidWagerSubmissionError) {
        throw new BadRequestException({ message: error.message });
      }
      if (isDatabaseUnavailable(error)) {
        throw new ServiceUnavailableException({ message: 'Database is temporarily unavailable' });
      }
      throw error;
    }
  }

  @Get('transactions/:id')
  async getById(@Param('id') id: string): Promise<unknown> {
    assertUuid(id, 'transaction id');
    try {
      const details = await this.getWagerTransaction.execute(id);
      if (!details) {
        throw new NotFoundException({ message: 'Wager transaction not found' });
      }
      return serializeTransaction(details);
    } catch (error) {
      if (isDatabaseUnavailable(error)) {
        throw new ServiceUnavailableException({ message: 'Database is temporarily unavailable' });
      }
      throw error;
    }
  }

}

function assertUuid(value: string, label: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException({ message: `${label} must be a UUID` });
  }
}
