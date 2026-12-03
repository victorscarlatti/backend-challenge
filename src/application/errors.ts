export class InvalidWagerSubmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWagerSubmissionError';
  }
}

export class InvalidWalletRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWalletRequestError';
  }
}

export class OptimisticWalletUpdateError extends Error {
  constructor(walletId: string) {
    super(`Wallet ${walletId} changed despite its row lock`);
    this.name = 'OptimisticWalletUpdateError';
  }
}
