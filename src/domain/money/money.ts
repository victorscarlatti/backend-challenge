import Decimal from 'decimal.js';
import { InvalidMoneyError, MoneyCurrencyMismatchError } from './errors';

export interface MoneyProps {
  amount: string;
  currency: string;
}

export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }
  private static readonly MAX = new Decimal('9999999999999999.99'); // cabe em NUMERIC(19,2)

  static from({ amount, currency }: MoneyProps): Money {
    if (typeof amount !== 'string' || !/^\d+\.\d{2}$/.test(amount)) {
      throw new InvalidMoneyError('Amount must be a non-negative decimal string with exactly 2 decimal places');
    }
    Money.assertValidCurrency(currency);

    const value = new Decimal(amount);
    if (value.greaterThan(Money.MAX)) {
      throw new InvalidMoneyError('Amount exceeds the maximum supported value');
    }
    return new Money(value, currency);
  }

  static zero(currency: string): Money {
    Money.assertValidCurrency(currency);
    return new Money(new Decimal(0), currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.fromComputed(
      Money.fromMinorUnits(Money.toMinorUnits(this.value) + Money.toMinorUnits(other.value)),
      this.currency,
    );
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.fromComputed(
      Money.fromMinorUnits(Money.toMinorUnits(this.value) - Money.toMinorUnits(other.value)),
      this.currency,
    );
  }

  negate(): Money {
    return Money.fromComputed(Money.fromMinorUnits(-Money.toMinorUnits(this.value)), this.currency);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isPositive(): boolean {
    return this.value.greaterThan(0);
  }

  isNegative(): boolean {
    return this.value.lessThan(0);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lessThan(other.value);
  }

  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.equals(other.value);
  }

  toJSON(): MoneyProps {
    return { amount: this.value.toFixed(2), currency: this.currency };
  }

  toString(): string {
    return this.value.toFixed(2);
  }

  private static fromComputed(value: Decimal, currency: string): Money {
    return new Money(value, currency);
  }

  private static toMinorUnits(value: Decimal): bigint {
    const fixed = value.toFixed(2);
    const negative = fixed.startsWith('-');
    const unsigned = negative ? fixed.slice(1) : fixed;
    const [whole = '0', fraction = '00'] = unsigned.split('.');
    const minorUnits = BigInt(`${whole}${fraction}`);

    return negative ? -minorUnits : minorUnits;
  }

  private static fromMinorUnits(value: bigint): Decimal {
    const negative = value < 0n;
    const digits = (negative ? -value : value).toString().padStart(3, '0');
    const whole = digits.slice(0, -2);
    const fraction = digits.slice(-2);

    return new Decimal(`${negative ? '-' : ''}${whole}.${fraction}`);
  }

  private static assertValidCurrency(currency: string): void {
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      throw new InvalidMoneyError('Currency must be a three-letter uppercase ISO-4217 code');
    }
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new MoneyCurrencyMismatchError(this.currency, other.currency);
    }
  }
}
