export const REFERENCE_RETRY_POLICY = Symbol('REFERENCE_RETRY_POLICY');

export interface ReferenceRetryPolicy {
  maxAttempts: number;
  ttlMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  batchSize: number;
  pollIntervalMs: number;
}

export function createReferenceRetryPolicy(): ReferenceRetryPolicy {
  const baseDelayMs = positiveInteger(process.env.REFERENCE_RETRY_BASE_DELAY_MS, 1_000);
  const maxDelayMs = positiveInteger(process.env.REFERENCE_RETRY_MAX_DELAY_MS, 5 * 60 * 1_000);
  if (maxDelayMs < baseDelayMs) {
    throw new Error('REFERENCE_RETRY_MAX_DELAY_MS must be greater than or equal to the base delay');
  }
  return {
    maxAttempts: positiveInteger(process.env.REFERENCE_RETRY_MAX_ATTEMPTS, 5),
    ttlMs: positiveInteger(process.env.REFERENCE_RETRY_TTL_MS, 24 * 60 * 60 * 1_000),
    baseDelayMs,
    maxDelayMs,
    batchSize: Math.min(
      positiveInteger(process.env.REFERENCE_RETRY_BATCH_SIZE, 10),
      100,
    ),
    pollIntervalMs: positiveInteger(process.env.REFERENCE_RETRY_POLL_INTERVAL_MS, 1_000),
  };
}

export function referenceRetryDelay(
  attempts: number,
  policy: Pick<ReferenceRetryPolicy, 'baseDelayMs' | 'maxDelayMs'>,
): number {
  return Math.min(policy.baseDelayMs * (2 ** Math.max(0, attempts - 1)), policy.maxDelayMs);
}

function positiveInteger(value: string | undefined, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`Expected a positive integer environment value, got "${value}"`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Environment value "${value}" exceeds the safe integer range`);
  }
  return parsed;
}
