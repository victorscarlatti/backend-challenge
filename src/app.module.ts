import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import {
  CreateWalletUseCase,
  GetWalletUseCase,
  GetWagerTransactionUseCase,
} from './application/wallet-use-cases';
import { SubmitWagerTransactionUseCase } from './application/submit-wager-transaction.use-case';
import ormConfig from './infrastructure/persistence/mikro-orm.config';
import { WageringController } from './interfaces/http/wagering.controller';
import { WalletsController } from './interfaces/http/wallets.controller';

@Module({
  imports: [MikroOrmModule.forRoot(ormConfig)],
  controllers: [WageringController, WalletsController],
  providers: [
    SubmitWagerTransactionUseCase,
    CreateWalletUseCase,
    GetWalletUseCase,
    GetWagerTransactionUseCase,
  ],
})
export class AppModule {}
