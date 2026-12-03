export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMoneyError';
  }
}

export class MoneyCurrencyMismatchError extends Error {
  constructor(expectedCurrency: string, actualCurrency: string) {
    super(`Currency mismatch: expected ${expectedCurrency}, received ${actualCurrency}`);
    this.name = 'MoneyCurrencyMismatchError';
  }
}
