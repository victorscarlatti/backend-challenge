import { Module } from '@nestjs/common';
import { createReferenceRetryPolicy, REFERENCE_RETRY_POLICY } from './reference-retry-policy';
import {
  CreateWalletUseCase,
  GetWalletUseCase,
  GetWalletLedgerUseCase,
  GetWagerTransactionUseCase,
  GetWagerTransactionByProviderUseCase,
  ReconcileWalletUseCase,
} from './wallet-use-cases';
import { SubmitWagerTransactionUseCase } from './submit-wager-transaction.use-case';
import { MetricsService } from '../infrastructure/observability/metrics.service';

@Module({
  providers: [
    { provide: REFERENCE_RETRY_POLICY, useFactory: createReferenceRetryPolicy },
    MetricsService,
    SubmitWagerTransactionUseCase,
    CreateWalletUseCase,
    GetWalletUseCase,
    GetWalletLedgerUseCase,
    GetWagerTransactionUseCase,
    GetWagerTransactionByProviderUseCase,
    ReconcileWalletUseCase,
  ],
  exports: [
    REFERENCE_RETRY_POLICY,
    MetricsService,
    SubmitWagerTransactionUseCase,
    CreateWalletUseCase,
    GetWalletUseCase,
    GetWalletLedgerUseCase,
    GetWagerTransactionUseCase,
    GetWagerTransactionByProviderUseCase,
    ReconcileWalletUseCase,
  ],
})
export class ApplicationModule {}
