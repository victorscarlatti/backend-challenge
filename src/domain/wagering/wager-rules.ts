import { FailureCode } from '../failure-code';
import { Money } from '../money/money';
import { InsufficientFundsError } from '../wallet/errors';
import { Wallet, WalletMovementProps } from '../wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { InvalidTransactionStateError } from './errors';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction';

const REVERSAL_KINDS: readonly WagerTransactionKind[] = [
  WagerTransactionKind.REFUND,
  WagerTransactionKind.ROLLBACK,
];

export interface ApplyWagerOptions {
  ledgerEntryId: string;
  at?: Date;
  reference?: WagerTransaction;
  reversedKinds?: readonly WagerTransactionKind[];
}

export type WagerRuleResult =
  | { status: WagerTransactionStatus.PROCESSED; balance: Money; ledgerEntry?: WalletLedgerEntry }
  | { status: WagerTransactionStatus.PENDING_REFERENCE }
  | { status: WagerTransactionStatus.REJECTED; failureCode: FailureCode };

export class WagerRules {
  static apply(
    transaction: WagerTransaction,
    wallet: Wallet,
    options: ApplyWagerOptions,
  ): WagerRuleResult {
    this.assertCanApply(transaction);

    const identityFailure = this.validateWallet(transaction, wallet);
    if (identityFailure) {
      return this.reject(transaction, identityFailure);
    }

    if (
      (transaction.requiresReference() || transaction.referenceExternalTransactionId !== undefined)
      && !options.reference
    ) {
      if (transaction.status === WagerTransactionStatus.PENDING) {
        transaction.markPendingReference();
      }
      return { status: WagerTransactionStatus.PENDING_REFERENCE };
    }

    if (
      options.reference
      && (options.reference.status === WagerTransactionStatus.PENDING
        || options.reference.status === WagerTransactionStatus.PENDING_REFERENCE)
    ) {
      if (transaction.status === WagerTransactionStatus.PENDING) {
        transaction.markPendingReference();
      }
      return { status: WagerTransactionStatus.PENDING_REFERENCE };
    }

    const referenceFailure = this.validateReference(transaction, options.reference);
    if (referenceFailure) {
      return this.reject(transaction, referenceFailure);
    }

    if (
      options.reference
      && transaction.requiresReference()
      && options.reversedKinds?.some((kind) => REVERSAL_KINDS.includes(kind))
    ) {
      return this.reject(transaction, FailureCode.REFERENCE_ALREADY_REVERSED);
    }

    if (options.reference && transaction.requiresReference()) {
      if (!transaction.money.equals(options.reference.money)) {
        return this.reject(transaction, FailureCode.AMOUNT_MISMATCH);
      }
    }

    if (transaction.kind === WagerTransactionKind.LOSS) {
      transaction.markProcessed(options.reference?.id, options.at ?? new Date());
      return { status: WagerTransactionStatus.PROCESSED, balance: wallet.balance };
    }

    const direction = transaction.ledgerDirectionFor(options.reference);
    const movementProps: WalletMovementProps = {
      money: transaction.money,
      transactionId: transaction.id,
      ledgerEntryId: options.ledgerEntryId,
      ...(options.at === undefined ? {} : { at: options.at }),
    };

    let movement: ReturnType<Wallet['debit']> | ReturnType<Wallet['credit']>;
    try {
      movement = direction === LedgerDirection.DEBIT
        ? wallet.debit(movementProps)
        : wallet.credit(movementProps);
    } catch (error) {
      if (!(error instanceof InsufficientFundsError)) {
        throw error;
      }
      const code = transaction.kind === WagerTransactionKind.ROLLBACK
        ? FailureCode.REVERSAL_WOULD_OVERDRAW
        : FailureCode.INSUFFICIENT_FUNDS;
      return this.reject(transaction, code);
    }

    transaction.markProcessed(options.reference?.id, options.at ?? new Date());
    return {
      status: WagerTransactionStatus.PROCESSED,
      balance: movement.balance,
      ledgerEntry: movement.ledgerEntry,
    };
  }

  private static validateWallet(
    transaction: WagerTransaction,
    wallet: Wallet,
  ): FailureCode | undefined {
    if (transaction.walletId !== wallet.id || transaction.playerId !== wallet.playerId) {
      return FailureCode.WALLET_NOT_FOUND;
    }
    if (transaction.money.currency !== wallet.currency) {
      return FailureCode.CURRENCY_MISMATCH;
    }
    return undefined;
  }

  private static validateReference(
    transaction: WagerTransaction,
    reference: WagerTransaction | undefined,
  ): FailureCode | undefined {
    if (!reference) {
      return undefined;
    }
    if (transaction.money.currency !== reference.money.currency) {
      return FailureCode.CURRENCY_MISMATCH;
    }
    if (reference.status !== WagerTransactionStatus.PROCESSED) {
      return FailureCode.REFERENCE_NOT_PROCESSED;
    }
    if (
      transaction.referenceExternalTransactionId !== reference.externalTransactionId
      || transaction.providerId !== reference.providerId
      || transaction.playerId !== reference.playerId
      || transaction.walletId !== reference.walletId
      || transaction.roundId !== reference.roundId
    ) {
      return FailureCode.REFERENCE_MISMATCH;
    }
    if (
      transaction.kind === WagerTransactionKind.WIN
      && reference.kind !== WagerTransactionKind.BET
    ) {
      return FailureCode.INVALID_REFERENCE_KIND;
    }
    if (
      transaction.kind === WagerTransactionKind.REFUND
      && reference.kind !== WagerTransactionKind.BET
    ) {
      return FailureCode.INVALID_REFERENCE_KIND;
    }
    if (
      transaction.kind === WagerTransactionKind.ROLLBACK
      && ![
        WagerTransactionKind.BET,
        WagerTransactionKind.WIN,
        WagerTransactionKind.REFUND,
      ].includes(reference.kind)
    ) {
      return FailureCode.INVALID_REFERENCE_KIND;
    }
    return undefined;
  }

  private static reject(
    transaction: WagerTransaction,
    failureCode: FailureCode,
  ): WagerRuleResult {
    transaction.reject(failureCode);
    return { status: WagerTransactionStatus.REJECTED, failureCode };
  }

  private static assertCanApply(transaction: WagerTransaction): void {
    if (
      transaction.status !== WagerTransactionStatus.PENDING
      && transaction.status !== WagerTransactionStatus.PENDING_REFERENCE
    ) {
      throw new InvalidTransactionStateError(
        `Cannot apply transaction in ${transaction.status} status`,
      );
    }
  }
}
