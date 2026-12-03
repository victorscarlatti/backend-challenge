import { describe, expect, test } from 'bun:test';
import { InvalidMessagingStateError } from './errors';
import { InboxMessage } from './inbox-message';

describe('InboxMessage', () => {
  test('receives and marks a message as processed', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const processedAt = new Date('2026-01-01T00:00:01.000Z');
    const message = InboxMessage.receive({
      messageId: 'message-1',
      consumerName: 'wager-consumer',
      payloadHash: 'payload-hash',
      receivedAt,
    });

    expect(message.isProcessed()).toBe(false);
    expect(message.processedAt).toBeUndefined();
    message.markProcessed(processedAt);
    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(processedAt);
  });

  test('returns defensive dates and can be rehydrated', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const processedAt = new Date('2026-01-01T00:00:01.000Z');
    const message = InboxMessage.receive({
      messageId: 'message-1',
      consumerName: 'wager-consumer',
      payloadHash: 'payload-hash',
      receivedAt,
    });
    receivedAt.setFullYear(2030);
    message.markProcessed(processedAt);

    const exposed = message.processedAt;
    exposed?.setFullYear(2040);
    const restored = InboxMessage.rehydrate({
      messageId: message.messageId,
      consumerName: message.consumerName,
      payloadHash: message.payloadHash,
      receivedAt: message.receivedAt,
      processedAt: message.processedAt,
    });

    expect(message.receivedAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(message.processedAt?.toISOString()).toBe('2026-01-01T00:00:01.000Z');
    expect(restored.isProcessed()).toBe(true);
  });

  test('rejects invalid input and duplicate processing', () => {
    expect(() => InboxMessage.receive({
      messageId: '',
      consumerName: 'wager-consumer',
      payloadHash: 'hash',
    })).toThrow(InvalidMessagingStateError);

    const message = InboxMessage.receive({
      messageId: 'message-1',
      consumerName: 'wager-consumer',
      payloadHash: 'hash',
    });
    expect(() => message.markProcessed(new Date(Number.NaN))).toThrow(InvalidMessagingStateError);
    message.markProcessed(new Date());
    expect(() => message.markProcessed(new Date())).toThrow(InvalidMessagingStateError);
  });
});
