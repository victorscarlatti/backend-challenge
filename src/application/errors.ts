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

export class InboxPayloadMismatchError extends Error {
  constructor(consumerName: string, messageId: string) {
    super(`Inbox identity ${consumerName}/${messageId} was reused with a different payload`);
    this.name = 'InboxPayloadMismatchError';
  }
}

export class InvalidLedgerQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidLedgerQueryError';
  }
}
