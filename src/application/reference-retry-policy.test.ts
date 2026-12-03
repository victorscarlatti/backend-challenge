import { describe, expect, test } from 'bun:test';
import { referenceRetryDelay } from './reference-retry-policy';

describe('reference retry backoff', () => {
  const policy = { baseDelayMs: 1_000, maxDelayMs: 5_000 };

  test('uses exponential delays and caps them', () => {
    expect(referenceRetryDelay(1, policy)).toBe(1_000);
    expect(referenceRetryDelay(2, policy)).toBe(2_000);
    expect(referenceRetryDelay(3, policy)).toBe(4_000);
    expect(referenceRetryDelay(4, policy)).toBe(5_000);
  });
});
