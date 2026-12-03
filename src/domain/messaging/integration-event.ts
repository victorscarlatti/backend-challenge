import { InvalidIntegrationEventError } from './errors';

export interface EventContext {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  causationId?: string;
}

export interface IntegrationEventProps<T> extends EventContext {
  aggregateId: string;
  data: T;
}

export interface IntegrationEventJson<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: T;
}

export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  public readonly eventId: string;
  public readonly aggregateId: string;
  public readonly correlationId: string;
  public readonly causationId: string | undefined;
  public readonly data: Readonly<T>;
  private readonly occurredAtTimestamp: number;

  protected constructor(props: IntegrationEventProps<T>) {
    IntegrationEvent.assertRequiredId(props.eventId, 'eventId');
    IntegrationEvent.assertRequiredId(props.aggregateId, 'aggregateId');
    IntegrationEvent.assertRequiredId(props.correlationId, 'correlationId');
    if (props.causationId !== undefined) {
      IntegrationEvent.assertRequiredId(props.causationId, 'causationId');
    }
    if (!(props.occurredAt instanceof Date) || !Number.isFinite(props.occurredAt.getTime())) {
      throw new InvalidIntegrationEventError('Event timestamp is invalid');
    }

    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAtTimestamp = props.occurredAt.getTime();
    this.data = IntegrationEvent.cloneAndFreeze(props.data);
  }

  get occurredAt(): Date {
    return new Date(this.occurredAtTimestamp);
  }

  toJSON(): IntegrationEventJson<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId === undefined ? {} : { causationId: this.causationId }),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data as T,
    };
  }

  private static assertRequiredId(value: string, name: string): void {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new InvalidIntegrationEventError(`${name} is required`);
    }
  }

  private static cloneAndFreeze<T>(value: T): Readonly<T> {
    const clone = JSON.parse(JSON.stringify(value)) as T;
    return IntegrationEvent.deepFreeze(clone);
  }

  private static deepFreeze<T>(value: T): Readonly<T> {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const nested of Object.values(value as Record<string, unknown>)) {
        IntegrationEvent.deepFreeze(nested);
      }
      Object.freeze(value);
    }
    return value;
  }
}
