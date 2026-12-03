import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { ApplicationModule } from './application/application.module';
import { MessagingModule } from './infrastructure/messaging/messaging.module';
import ormConfig from './infrastructure/persistence/mikro-orm.config';
import { WageringController } from './interfaces/http/wagering.controller';
import { WalletsController } from './interfaces/http/wallets.controller';
import { ProviderTransactionsController } from './interfaces/http/provider-transactions.controller';
import { HealthController } from './interfaces/http/health.controller';
import { MetricsController } from './interfaces/http/metrics.controller';

@Module({
  imports: [
    MikroOrmModule.forRoot(ormConfig),
    ApplicationModule,
    MessagingModule,
  ],
  controllers: [
    WageringController,
    WalletsController,
    ProviderTransactionsController,
    HealthController,
    MetricsController,
  ],
})
export class AppModule {}
