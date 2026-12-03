export class InvalidMessagingStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMessagingStateError';
  }
}

export class InvalidIntegrationEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIntegrationEventError';
  }
}
