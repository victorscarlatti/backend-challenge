import { FailureCode } from '../failure-code';
import { MoneyProps } from '../money/money';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { Wallet } from '../wallet/wallet';
import { InvalidIntegrationEventError } from './errors';
import {
  EventContext,
  IntegrationEvent,
  IntegrationEventProps,
} from './integration-event';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../wagering/wager-transaction';

export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  balance: MoneyProps;
}

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  referenceExternalTransactionId: string;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  private constructor(props: IntegrationEventProps<WagerTransactionProcessedData>) {
    super(props);
    Object.freeze(this);
  }

  static from(
    transaction: WagerTransaction,
    balance: MoneyProps,
    context: EventContext,
  ): WagerTransactionProcessed {
    if (transaction.status !== WagerTransactionStatus.PROCESSED) {
      throw new InvalidIntegrationEventError('Cannot publish a transaction that is not processed');
    }
    if (balance.currency !== transaction.money.currency) {
      throw new InvalidIntegrationEventError('Event balance currency does not match the transaction');
    }

    return new WagerTransactionProcessed({
      ...context,
      aggregateId: transaction.id,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        balance,
      },
    });
  }
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  private constructor(props: IntegrationEventProps<WagerTransactionRejectedData>) {
    super(props);
    Object.freeze(this);
  }

  static from(
    transaction: WagerTransaction,
    context: EventContext,
  ): WagerTransactionRejected {
    if (
      transaction.status !== WagerTransactionStatus.REJECTED
      || transaction.failureCode === undefined
    ) {
      throw new InvalidIntegrationEventError('Cannot publish a transaction that was not rejected');
    }

    return new WagerTransactionRejected({
      ...context,
      aggregateId: transaction.id,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        failureCode: transaction.failureCode,
      },
    });
  }
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  private constructor(props: IntegrationEventProps<WalletBalanceChangedData>) {
    super(props);
    Object.freeze(this);
  }

  static from(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    context: EventContext,
  ): WalletBalanceChanged {
    if (wallet.id !== entry.walletId || !entry.isBalanced()) {
      throw new InvalidIntegrationEventError('Ledger entry does not belong to this wallet or is unbalanced');
    }
    if (
      wallet.currency !== entry.money.currency
      || wallet.currency !== entry.balanceBefore.currency
      || wallet.currency !== entry.balanceAfter.currency
    ) {
      throw new InvalidIntegrationEventError('Ledger entry currency does not match the wallet');
    }

    return new WalletBalanceChanged({
      ...context,
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: wallet.version,
      },
    });
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  private constructor(props: IntegrationEventProps<WagerTransactionPendingReferenceData>) {
    super(props);
    Object.freeze(this);
  }

  static from(
    transaction: WagerTransaction,
    context: EventContext,
  ): WagerTransactionPendingReference {
    if (
      transaction.status !== WagerTransactionStatus.PENDING_REFERENCE
      || transaction.referenceExternalTransactionId === undefined
    ) {
      throw new InvalidIntegrationEventError('Transaction is not waiting for a reference');
    }

    return new WagerTransactionPendingReference({
      ...context,
      aggregateId: transaction.id,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        referenceExternalTransactionId: transaction.referenceExternalTransactionId,
      },
    });
  }
}
