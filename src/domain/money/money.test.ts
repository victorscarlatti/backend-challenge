import { describe, expect, test } from 'bun:test';
import { InvalidMoneyError, MoneyCurrencyMismatchError } from './errors';
import { Money } from './money';

describe('Money', () => {
  test.each([
    ['NaN', 'NaN'],
    ['positive infinity', 'Infinity'],
    ['negative infinity', '-Infinity'],
    ['scientific notation', '1e3'],
    ['empty string', ''],
    ['more than 2 decimal places', '1.001'],
    ['negative amount', '-0.01'],
    ['negative zero input', '-0.00'],
    ['non-decimal input', 'abc'],
  ])('rejects %s', (_description, amount) => {
    expect(() => Money.from({ amount, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  test('rejects an invalid currency code', () => {
    expect(() => Money.from({ amount: '1.00', currency: 'brl' })).toThrow(InvalidMoneyError);
    expect(() => Money.zero('')).toThrow(InvalidMoneyError);
  });

  test('adds decimal values without floating-point precision loss', () => {
    expect(Money.from({ amount: '0.10', currency: 'BRL' })
      .add(Money.from({ amount: '0.20', currency: 'BRL' }))
      .toString()).toBe('0.30');
  });

  test('supports exact subtraction and negative computed values', () => {
    const result = Money.from({ amount: '0.10', currency: 'BRL' })
      .subtract(Money.from({ amount: '0.20', currency: 'BRL' }));

    expect(result.toString()).toBe('-0.10');
    expect(result.isNegative()).toBe(true);
    expect(result.isPositive()).toBe(false);
  });

  test('negates values without changing the original and handles zero', () => {
    const amount = Money.from({ amount: '12.34', currency: 'BRL' });
    const zero = Money.zero('BRL');

    expect(amount.negate().toString()).toBe('-12.34');
    expect(amount.toString()).toBe('12.34');
    expect(zero.negate().isZero()).toBe(true);
    expect(zero.isPositive()).toBe(false);
    expect(zero.isNegative()).toBe(false);
    expect(zero.toString()).toBe('0.00');
  });

  test('does not mutate operands and returns immutable instances', () => {
    const first = Money.from({ amount: '1.25', currency: 'BRL' });
    const second = Money.from({ amount: '2.00', currency: 'BRL' });

    first.add(second);

    expect(first.toString()).toBe('1.25');
    expect(second.toString()).toBe('2.00');
    expect(Object.isFrozen(first)).toBe(true);
  });

  test('compares values and serializes with a fixed scale of 2', () => {
    const amount = Money.from({ amount: '1.00', currency: 'BRL' });

    expect(amount.toJSON()).toEqual({ amount: '1.00', currency: 'BRL' });
    expect(amount.isLessThan(Money.from({ amount: '1.01', currency: 'BRL' }))).toBe(true);
    expect(amount.equals(Money.from({ amount: '1.00', currency: 'BRL' }))).toBe(true);
  });

  test('throws when comparing or combining different currencies', () => {
    const brl = Money.from({ amount: '1.00', currency: 'BRL' });
    const usd = Money.from({ amount: '1.00', currency: 'USD' });

    expect(() => brl.add(usd)).toThrow(MoneyCurrencyMismatchError);
    expect(() => brl.subtract(usd)).toThrow(MoneyCurrencyMismatchError);
    expect(() => brl.isLessThan(usd)).toThrow(MoneyCurrencyMismatchError);
    expect(() => brl.equals(usd)).toThrow(MoneyCurrencyMismatchError);
  });
});
