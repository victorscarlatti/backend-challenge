interface DatabaseErrorDetails {
  code?: string;
  constraint?: string;
}

export function getDatabaseErrorDetails(error: unknown): DatabaseErrorDetails {
  const seen = new Set<object>();
  const details: DatabaseErrorDetails = {};
  let current: unknown = error;

  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (details.code === undefined && typeof record.code === 'string') {
      details.code = record.code;
    }
    if (details.constraint === undefined && typeof record.constraint === 'string') {
      details.constraint = record.constraint;
    }
    current = record.cause ?? record.originalError ?? record.driverException;
  }

  return details;
}

export function isDatabaseUnavailable(error: unknown): boolean {
  const { code } = getDatabaseErrorDetails(error);
  if (code === undefined) {
    return false;
  }
  return code.startsWith('08')
    || ['57P01', '57P02', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
      'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code);
}
