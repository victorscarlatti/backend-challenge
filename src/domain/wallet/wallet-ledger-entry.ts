import { Money } from '../money/money';
import { InvalidLedgerEntryError } from './errors';

export enum LedgerDirection {
  DEBIT = 'DEBIT',
  CREDIT = 'CREDIT',
}

export interface CreateLedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

export type LedgerEntryState = CreateLedgerEntryProps;

export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    private readonly createdAtTimestamp: number,
  ) {
    Object.freeze(this);
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    this.assertRequiredId(props.id, 'id');
    this.assertRequiredId(props.walletId, 'walletId');
    this.assertRequiredId(props.transactionId, 'transactionId');
    if (!Object.values(LedgerDirection).includes(props.direction)) {
      throw new InvalidLedgerEntryError('Ledger direction is invalid');
    }
    if (!(props.createdAt instanceof Date) || !Number.isFinite(props.createdAt.getTime())) {
      throw new InvalidLedgerEntryError('Ledger entry timestamp is invalid');
    }
    if (props.balanceBefore.isNegative() || props.balanceAfter.isNegative()) {
      throw new InvalidLedgerEntryError('Ledger balances cannot be negative');
    }
    if (!props.money.isPositive()) {
      throw new InvalidLedgerEntryError('Ledger movement amount must be greater than zero');
    }
    if (
      props.money.currency !== props.balanceBefore.currency
      || props.money.currency !== props.balanceAfter.currency
    ) {
      throw new InvalidLedgerEntryError('Ledger entry values must use the same currency');
    }

    const expectedBalance = props.direction === LedgerDirection.DEBIT
      ? props.balanceBefore.subtract(props.money)
      : props.balanceBefore.add(props.money);
    if (!expectedBalance.equals(props.balanceAfter)) {
      throw new InvalidLedgerEntryError('Ledger entry does not balance');
    }

    return new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      props.createdAt.getTime(),
    );
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt.getTime(),
    );
  }

  get createdAt(): Date {
    return new Date(this.createdAtTimestamp);
  }

  isBalanced(): boolean {
    if (
      this.money.currency !== this.balanceBefore.currency
      || this.money.currency !== this.balanceAfter.currency
    ) {
      return false;
    }
    const expectedBalance = this.direction === LedgerDirection.DEBIT
      ? this.balanceBefore.subtract(this.money)
      : this.balanceBefore.add(this.money);

    return expectedBalance.equals(this.balanceAfter);
  }

  private static assertRequiredId(value: string, name: string): void {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new InvalidLedgerEntryError(`${name} is required`);
    }
  }
}
