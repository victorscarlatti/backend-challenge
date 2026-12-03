import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { WagerTransaction, WagerTransactionKind as Kind } from '../wagering/wager-transaction';
import { InvalidMessagingStateError } from './errors';
import { EventContext } from './integration-event';
import { OutboxMessage } from './outbox-message';
import { WagerTransactionProcessed } from './events';

const now = new Date('2026-01-01T00:00:00.000Z');

function createEvent(): WagerTransactionProcessed {
  const transaction = WagerTransaction.create({
    id: 'transaction-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    idempotencyKey: 'key-1',
    payloadHash: 'hash',
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: Kind.BET,
    money: Money.from({ amount: '10.00', currency: 'BRL' }),
  });
  transaction.markProcessed(undefined, now);
  const context: EventContext = {
    eventId: 'event-1',
    correlationId: 'correlation-1',
    occurredAt: now,
  };
  return WagerTransactionProcessed.from(
    transaction,
    { amount: '90.00', currency: 'BRL' },
    context,
  );
}

describe('OutboxMessage', () => {
  test('enqueues a serialized event and starts pending at attempt zero', () => {
    const outbox = OutboxMessage.enqueue(createEvent());

    expect(outbox.id).toBe('event-1');
    expect(outbox.aggregateId).toBe('transaction-1');
    expect(outbox.eventType).toBe('WagerTransactionProcessed');
    expect(outbox.attempts).toBe(0);
    expect(outbox.isPending()).toBe(true);
    expect(outbox.isDue(now)).toBe(true);
    expect(outbox.payload.eventId).toBe('event-1');
    expect(Object.isFrozen(outbox.payload)).toBe(true);
    expect(Object.isFrozen(outbox.payload.data)).toBe(true);
  });

  test('applies exponential retry delays and caps them at five minutes', () => {
    const outbox = OutboxMessage.enqueue(createEvent());

    outbox.scheduleRetry(now);
    expect(outbox.attempts).toBe(1);
    expect(outbox.nextAttemptAt?.getTime()).toBe(now.getTime() + 1_000);
    expect(outbox.isDue(now)).toBe(false);
    expect(outbox.isDue(new Date(now.getTime() + 1_000))).toBe(true);

    outbox.scheduleRetry(new Date(now.getTime() + 1_000));
    expect(outbox.attempts).toBe(2);
    expect(outbox.nextAttemptAt?.getTime()).toBe(now.getTime() + 3_000);

    for (let attempt = 2; attempt < 12; attempt += 1) {
      outbox.scheduleRetry(now);
    }
    expect(outbox.attempts).toBe(12);
    expect(outbox.nextAttemptAt?.getTime()).toBe(now.getTime() + 5 * 60 * 1_000);
  });

  test('marks a message published and refuses further retries or publication', () => {
    const outbox = OutboxMessage.enqueue(createEvent());
    outbox.markPublished(now);

    expect(outbox.isPending()).toBe(false);
    expect(outbox.isDue(now)).toBe(false);
    expect(outbox.publishedAt).toEqual(now);
    expect(() => outbox.markPublished(now)).toThrow(InvalidMessagingStateError);
    expect(() => outbox.scheduleRetry(now)).toThrow(InvalidMessagingStateError);
  });

  test('rehydrates delivery state and returns defensive date copies', () => {
    const message = OutboxMessage.enqueue(createEvent());
    message.scheduleRetry(now);
    const restored = OutboxMessage.rehydrate({
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: message.payload,
      occurredAt: message.occurredAt,
      attempts: message.attempts,
      nextAttemptAt: message.nextAttemptAt,
    });
    const nextAttemptAt = restored.nextAttemptAt;
    nextAttemptAt?.setFullYear(2040);

    expect(restored.attempts).toBe(1);
    expect(restored.nextAttemptAt?.getTime()).toBe(now.getTime() + 1_000);
    expect(restored.isDue(new Date(now.getTime() + 999))).toBe(false);
  });
});
