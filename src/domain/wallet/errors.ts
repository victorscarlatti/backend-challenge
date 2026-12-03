export class InsufficientFundsError extends Error {
  constructor() {
    super('Wallet balance is insufficient for this debit');
    this.name = 'InsufficientFundsError';
  }
}

export class InvalidWalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWalletError';
  }
}

export class InvalidLedgerEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidLedgerEntryError';
  }
}
