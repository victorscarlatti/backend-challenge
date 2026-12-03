import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isDatabaseUnavailable } from '../../application/database-errors';
import { InvalidLedgerQueryError, InvalidWalletRequestError } from '../../application/errors';
import {
  CreateWalletUseCase,
  GetWalletLedgerUseCase,
  GetWalletUseCase,
  ReconcileWalletUseCase,
} from '../../application/wallet-use-cases';

@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly createWallet: CreateWalletUseCase,
    private readonly getWallet: GetWalletUseCase,
    private readonly getWalletLedger: GetWalletLedgerUseCase,
    private readonly reconcileWallet: ReconcileWalletUseCase,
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

  @Get(':id/ledger')
  async getLedger(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit = '50',
  ): Promise<unknown> {
    assertUuid(id);
    const parsedLimit = parseLimit(limit);
    try {
      const page = await this.getWalletLedger.execute(id, cursor, parsedLimit);
      if (!page) {
        throw new NotFoundException({ message: 'Wallet not found' });
      }
      return page;
    } catch (error) {
      if (error instanceof InvalidLedgerQueryError) {
        throw new BadRequestException({ message: error.message });
      }
      if (isDatabaseUnavailable(error)) {
        throw new ServiceUnavailableException({ message: 'Database is temporarily unavailable' });
      }
      throw error;
    }
  }

  @Post(':id/reconciliation')
  async reconcile(@Param('id') id: string): Promise<unknown> {
    assertUuid(id);
    try {
      const result = await this.reconcileWallet.execute(id);
      if (!result) {
        throw new NotFoundException({ message: 'Wallet not found' });
      }
      return result;
    } catch (error) {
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

function parseLimit(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new BadRequestException({ message: 'limit must be an integer between 1 and 100' });
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new BadRequestException({ message: 'limit must be an integer between 1 and 100' });
  }
  return parsed;
}

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException({ message: 'wallet id must be a UUID' });
  }
}
