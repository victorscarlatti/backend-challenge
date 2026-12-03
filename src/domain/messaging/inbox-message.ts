import { InvalidMessagingStateError } from './errors';

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt?: Date;
}

export interface InboxMessageState {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt?: Date;
}

export class InboxMessage {
  private processedAtTimestamp: number | undefined;

  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    private readonly receivedAtTimestamp: number,
    processedAt: Date | undefined,
  ) {
    this.processedAtTimestamp = processedAt?.getTime();
  }

  static receive(props: ReceiveInboxProps): InboxMessage {
    this.assertRequired(props.messageId, 'messageId');
    this.assertRequired(props.consumerName, 'consumerName');
    this.assertRequired(props.payloadHash, 'payloadHash');
    const receivedAt = props.receivedAt ?? new Date();
    this.assertValidDate(receivedAt, 'receivedAt');
    return new InboxMessage(
      props.messageId,
      props.consumerName,
      props.payloadHash,
      receivedAt.getTime(),
      undefined,
    );
  }

  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(
      state.messageId,
      state.consumerName,
      state.payloadHash,
      state.receivedAt.getTime(),
      state.processedAt,
    );
  }

  get receivedAt(): Date {
    return new Date(this.receivedAtTimestamp);
  }

  get processedAt(): Date | undefined {
    return this.processedAtTimestamp === undefined
      ? undefined
      : new Date(this.processedAtTimestamp);
  }

  isProcessed(): boolean {
    return this.processedAtTimestamp !== undefined;
  }

  markProcessed(at: Date): void {
    if (this.isProcessed()) {
      throw new InvalidMessagingStateError('Inbox message has already been processed');
    }
    InboxMessage.assertValidDate(at, 'processedAt');
    this.processedAtTimestamp = at.getTime();
  }

  private static assertRequired(value: string, name: string): void {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new InvalidMessagingStateError(`${name} is required`);
    }
  }

  private static assertValidDate(value: Date, name: string): void {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new InvalidMessagingStateError(`${name} is invalid`);
    }
  }
}
