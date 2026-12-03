import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Body,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CreateWalletUseCase, GetWalletUseCase } from '../../application/wallet-use-cases';
import { isDatabaseUnavailable } from '../../application/database-errors';
import { InvalidWalletRequestError } from '../../application/errors';

@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly createWallet: CreateWalletUseCase,
    private readonly getWallet: GetWalletUseCase,
  ) { }

  @Post()
  async create(@Body() body: unknown): Promise<unknown> {
    try {
      const result = await this.createWallet.execute(body);
      if ('type' in result && result.type === 'DUPLICATE_WALLET') {
        throw new ConflictException({ message: 'A wallet already exists for this player and currency' });
      }
      return result;
    } catch (error) {
      if (error instanceof InvalidWalletRequestError) {
        throw new BadRequestException({ message: error.message });
      }
      if (isDatabaseUnavailable(error)) {
        throw new ServiceUnavailableException({ message: 'Database is temporarily unavailable' });
      }
      throw error;
    }
  }

  @Get(':id')
  async getById(@Param('id') id: string): Promise<unknown> {
    assertUuid(id);
    try {
      const wallet = await this.getWallet.execute(id);
      if (!wallet) {
        throw new NotFoundException({ message: 'Wallet not found' });
      }
      return {
        id: wallet.id,
        playerId: wallet.playerId,
        balance: wallet.balance.toJSON(),
        version: wallet.version,
      };
    } catch (error) {
      if (isDatabaseUnavailable(error)) {
        throw new ServiceUnavailableException({ message: 'Database is temporarily unavailable' });
      }
      throw error;
    }
  }
}

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException({ message: 'wallet id must be a UUID' });
  }
}
