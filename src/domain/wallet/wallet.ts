import { Money } from '../money/money';
import { MoneyCurrencyMismatchError } from '../money/errors';
import { InsufficientFundsError, InvalidWalletError } from './errors';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  createdAt?: Date;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WalletMovementProps {
  money: Money;
  transactionId: string;
  ledgerEntryId: string;
  at?: Date;
}

export interface WalletMovement {
  balance: Money;
  ledgerEntry: WalletLedgerEntry;
}

export class Wallet {
  private _balance: Money;
  private _version: number;
  private updatedAtTimestamp: number;

  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    balance: Money,
    version: number,
    private readonly createdAtTimestamp: number,
    updatedAt: Date,
  ) {
    this._balance = balance;
    this._version = version;
    this.updatedAtTimestamp = updatedAt.getTime();
  }

  static open(props: OpenWalletProps): Wallet {
    this.assertRequiredId(props.id, 'id');
    this.assertRequiredId(props.playerId, 'playerId');
    if (props.initialBalance.isNegative()) {
      throw new InvalidWalletError('Initial wallet balance cannot be negative');
    }
    const createdAt = props.createdAt ?? new Date();
    this.assertValidDate(createdAt);

    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      createdAt.getTime(),
      createdAt,
    );
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt.getTime(),
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get createdAt(): Date {
    return new Date(this.createdAtTimestamp);
  }

  get updatedAt(): Date {
    return new Date(this.updatedAtTimestamp);
  }

  debit(props: WalletMovementProps): WalletMovement {
    this.assertSameCurrency(props.money);
    this.assertNonNegativeAmount(props.money);
    if (this._balance.isLessThan(props.money)) {
      throw new InsufficientFundsError();
    }
    return this.applyMovement(props, LedgerDirection.DEBIT);
  }

  credit(props: WalletMovementProps): WalletMovement {
    this.assertSameCurrency(props.money);
    this.assertNonNegativeAmount(props.money);
    return this.applyMovement(props, LedgerDirection.CREDIT);
  }

  private applyMovement(props: WalletMovementProps, direction: LedgerDirection): WalletMovement {
    const at = props.at ?? new Date();
    Wallet.assertValidDate(at);
    const balanceBefore = this._balance;
    const balanceAfter = direction === LedgerDirection.DEBIT
      ? balanceBefore.subtract(props.money)
      : balanceBefore.add(props.money);
    const ledgerEntry = WalletLedgerEntry.create({
      id: props.ledgerEntryId,
      walletId: this.id,
      transactionId: props.transactionId,
      direction,
      money: props.money,
      balanceBefore,
      balanceAfter,
      createdAt: at,
    });

    if (!balanceBefore.equals(balanceAfter)) {
      this._balance = balanceAfter;
      this._version += 1;
      this.updatedAtTimestamp = at.getTime();
    }

    return { balance: this._balance, ledgerEntry };
  }

  private assertSameCurrency(money: Money): void {
    if (this.currency !== money.currency) {
      throw new MoneyCurrencyMismatchError(this.currency, money.currency);
    }
  }

  private assertNonNegativeAmount(money: Money): void {
    if (money.isNegative()) {
      throw new InvalidWalletError('Wallet movement amount cannot be negative');
    }
  }

  private static assertRequiredId(value: string, name: string): void {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new InvalidWalletError(`${name} is required`);
    }
  }

  private static assertValidDate(value: Date): void {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new InvalidWalletError('Wallet timestamp is invalid');
    }
  }
}
