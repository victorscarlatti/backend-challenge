import { IntegrationEvent } from './integration-event';
import { InvalidMessagingStateError } from './errors';

const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 5 * 60 * 1_000;

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date;
  publishedAt?: Date;
}

export class OutboxMessage {
  private attemptsCount: number;
  private nextAttemptAtTimestamp: number | undefined;
  private publishedAtTimestamp: number | undefined;

  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    private readonly occurredAtTimestamp: number,
    attempts: number,
    nextAttemptAt: Date | undefined,
    publishedAt: Date | undefined,
  ) {
    this.attemptsCount = attempts;
    this.nextAttemptAtTimestamp = nextAttemptAt?.getTime();
    this.publishedAtTimestamp = publishedAt?.getTime();
  }

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const eventPayload = OutboxMessage.cloneAndFreeze(event.toJSON()) as Record<string, unknown>;
    const occurredAt = event.occurredAt;
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      eventPayload,
      occurredAt.getTime(),
      0,
      undefined,
      undefined,
    );
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      OutboxMessage.cloneAndFreeze(state.payload),
      state.occurredAt.getTime(),
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  get attempts(): number {
    return this.attemptsCount;
  }

  get occurredAt(): Date {
    return new Date(this.occurredAtTimestamp);
  }

  get nextAttemptAt(): Date | undefined {
    return this.nextAttemptAtTimestamp === undefined
      ? undefined
      : new Date(this.nextAttemptAtTimestamp);
  }

  get publishedAt(): Date | undefined {
    return this.publishedAtTimestamp === undefined
      ? undefined
      : new Date(this.publishedAtTimestamp);
  }

  isPending(): boolean {
    return this.publishedAtTimestamp === undefined;
  }

  isDue(now: Date): boolean {
    OutboxMessage.assertValidDate(now, 'now');
    return this.isPending()
      && (this.nextAttemptAtTimestamp === undefined || this.nextAttemptAtTimestamp <= now.getTime());
  }

  markPublished(at: Date): void {
    if (!this.isPending()) {
      throw new InvalidMessagingStateError('Outbox message has already been published');
    }
    OutboxMessage.assertValidDate(at, 'publishedAt');
    this.publishedAtTimestamp = at.getTime();
  }

  scheduleRetry(now: Date): void {
    if (!this.isPending()) {
      throw new InvalidMessagingStateError('Cannot retry a published outbox message');
    }
    OutboxMessage.assertValidDate(now, 'now');
    this.attemptsCount += 1;
    const exponentialDelay = BASE_RETRY_DELAY_MS * (2 ** (this.attemptsCount - 1));
    const delay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);
    this.nextAttemptAtTimestamp = now.getTime() + delay;
  }

  private static cloneAndFreeze<T>(value: T): Readonly<T> {
    const clone = JSON.parse(JSON.stringify(value)) as T;
    return OutboxMessage.deepFreeze(clone);
  }

  private static deepFreeze<T>(value: T): Readonly<T> {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const nested of Object.values(value as Record<string, unknown>)) {
        OutboxMessage.deepFreeze(nested);
      }
      Object.freeze(value);
    }
    return value;
  }

  private static assertValidDate(value: Date, name: string): void {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new InvalidMessagingStateError(`${name} is invalid`);
    }
  }
}
