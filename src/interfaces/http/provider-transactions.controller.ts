import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isDatabaseUnavailable } from '../../application/database-errors';
import { GetWagerTransactionByProviderUseCase } from '../../application/wallet-use-cases';
import { serializeTransaction } from './wagering-serializer';

@Controller('providers')
export class ProviderTransactionsController {
  constructor(
    private readonly getWagerTransactionByProvider: GetWagerTransactionByProviderUseCase,
  ) { }

  @Get(':providerId/wagering/transactions/:externalTransactionId')
  async getByProvider(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ): Promise<unknown> {
    if (providerId.trim().length === 0 || providerId.length > 128) {
      throw new BadRequestException({ message: 'providerId is invalid' });
    }
    if (externalTransactionId.trim().length === 0 || externalTransactionId.length > 255) {
      throw new BadRequestException({ message: 'externalTransactionId is invalid' });
    }
    try {
      const details = await this.getWagerTransactionByProvider.execute(
        providerId,
        externalTransactionId,
      );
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
