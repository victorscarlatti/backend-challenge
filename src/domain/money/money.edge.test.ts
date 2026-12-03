import { describe, expect, test } from 'bun:test';
import { InvalidMoneyError, MoneyCurrencyMismatchError } from './errors';
import { Money } from './money';

describe('Money edge cases', () => {
  test.each([
    '', ' ', '.5', '1.', '1', '1.5', ' 1.00', '1.00 ', '+1.00', '-1.00', '-0.00',
    '1,00', '1e3', '1E3', '0x10', 'NaN', 'Infinity', '1.001', '١٢٣',
    '10000000000000000.00',
  ])('rejects %p', (amount) => {
    expect(() => Money.from({ amount, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  test.each([
    ['0.00', '0.00'],
    ['25.00', '25.00'],
    ['0.01', '0.01'],
    ['9999999999999999.99', '9999999999999999.99'],
  ])('accepts %p', (amount, expected) => {
    expect(Money.from({ amount, currency: 'BRL' }).toJSON().amount).toBe(expected);
  });

  test('subtract to zero is "0.00", never "-0.00"', () => {
    const a = Money.from({ amount: '10.00', currency: 'BRL' });
    expect(a.subtract(a).toJSON().amount).toBe('0.00');
    expect(Money.zero('BRL').negate().toJSON().amount).toBe('0.00');
  });

  test('equals and isLessThan throw on different currencies', () => {
    const brl = Money.from({ amount: '1.00', currency: 'BRL' });
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => brl.equals(usd)).toThrow(MoneyCurrencyMismatchError);
    expect(() => brl.isLessThan(usd)).toThrow(MoneyCurrencyMismatchError);
  });

  test('computed negative values serialize with a minus sign', () => {
    const a = Money.from({ amount: '1.00', currency: 'BRL' });
    const b = Money.from({ amount: '2.50', currency: 'BRL' });
    expect(a.subtract(b).toJSON().amount).toBe('-1.50');
  });
});