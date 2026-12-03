import { describe, expect, test } from 'bun:test';
import { FailureCode } from '../failure-code';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { InvalidTransactionStateError } from './errors';
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from './wager-transaction';
import { WagerRules } from './wager-rules';

const money = (amount: string, currency = 'BRL'): Money => Money.from({ amount, currency });

function wallet(balance = '100.00', id = 'wallet-1', playerId = 'player-1'): Wallet {
  return Wallet.open({ id, playerId, initialBalance: money(balance) });
}

function wager(
  kind: Kind,
  options: {
    amount?: string;
    currency?: string;
    providerId?: string;
    playerId?: string;
    walletId?: string;
    roundId?: string;
    referenceExternalTransactionId?: string;
    id?: string;
  } = {},
): WagerTransaction {
  const externalTransactionId = options.id ?? `${kind.toLowerCase()}-external`;
  return WagerTransaction.create({
    id: options.id ?? `${kind.toLowerCase()}-id`,
    providerId: options.providerId ?? 'provider-1',
    externalTransactionId,
    idempotencyKey: `${externalTransactionId}-key`,
    payloadHash: 'hash',
    walletId: options.walletId ?? 'wallet-1',
    playerId: options.playerId ?? 'player-1',
    roundId: options.roundId ?? 'round-1',
    gameId: 'game-1',
    kind,
    money: money(options.amount ?? '10.00', options.currency),
    ...(options.referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId: options.referenceExternalTransactionId }),
  });
}

function processedReference(
  kind: Kind,
  options: Parameters<typeof wager>[1] = {},
): WagerTransaction {
  const reference = wager(kind, {
    id: 'reference',
    ...options,
    ...(
      kind === Kind.REFUND || kind === Kind.ROLLBACK
        ? { referenceExternalTransactionId: options.referenceExternalTransactionId ?? 'parent-external' }
        : {}
    ),
  });
  reference.markProcessed(
    reference.requiresReference() ? 'parent-id' : undefined,
    new Date(),
  );
  return reference;
}

function apply(
  transaction: WagerTransaction,
  target: Wallet,
  options: {
    reference?: WagerTransaction;
    reversedKinds?: readonly Kind[];
  } = {},
) {
  return WagerRules.apply(transaction, target, {
    ledgerEntryId: `entry-${transaction.id}`,
    ...options,
  });
}

describe('WagerRules balance effects', () => {
  test('BET debits the wallet and returns a balanced ledger entry', () => {
    const target = wallet();
    const transaction = wager(Kind.BET, { amount: '25.00' });
    const result = apply(transaction, target);

    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('75.00');
    expect(result.ledgerEntry?.direction).toBe('DEBIT');
    expect(result.ledgerEntry?.isBalanced()).toBe(true);
    expect(transaction.status).toBe(Status.PROCESSED);
  });

  test('rejects BET with insufficient funds and leaves balance unchanged', () => {
    const target = wallet('5.00');
    const transaction = wager(Kind.BET, { amount: '6.00' });
    const result = apply(transaction, target);

    expect(result).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.INSUFFICIENT_FUNDS,
    });
    expect(target.balance.toString()).toBe('5.00');
    expect(transaction.failureCode).toBe(FailureCode.INSUFFICIENT_FUNDS);
  });

  test('WIN credits the wallet', () => {
    const target = wallet();
    const result = apply(wager(Kind.WIN, { amount: '20.00' }), target);
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('120.00');
    expect(result.ledgerEntry?.direction).toBe('CREDIT');
  });

  test('WIN optionally validates a referenced BET and waits if that reference is missing', () => {
    const target = wallet();
    const reference = processedReference(Kind.BET, { amount: '25.00' });
    const win = wager(Kind.WIN, {
      amount: '40.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

    expect(apply(win, target)).toEqual({ status: Status.PENDING_REFERENCE });
    expect(win.status).toBe(Status.PENDING_REFERENCE);

    const result = apply(win, target, { reference });
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('140.00');
    expect(win.referenceTransactionId).toBe(reference.id);
  });

  test('LOSS is processed without changing the balance or creating a ledger entry', () => {
    const target = wallet();
    const result = apply(wager(Kind.LOSS), target);
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('100.00');
    expect(result.ledgerEntry).toBeUndefined();
    expect(target.version).toBe(1);
  });

  test('REFUND credits a matching processed BET exactly once', () => {
    const target = wallet();
    const reference = processedReference(Kind.BET, { amount: '10.00' });
    const refund = wager(Kind.REFUND, {
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

    const result = apply(refund, target, { reference });
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('110.00');
    expect(result.ledgerEntry?.direction).toBe('CREDIT');
    expect(refund.referenceTransactionId).toBe(reference.id);

    const duplicate = wager(Kind.REFUND, {
      id: 'refund-duplicate',
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });
    expect(apply(duplicate, target, { reference, reversedKinds: [Kind.REFUND] }))
      .toEqual({ status: Status.REJECTED, failureCode: FailureCode.REFERENCE_ALREADY_REVERSED });
  });

  test('ROLLBACK reverses a processed BET by crediting', () => {
    const target = wallet('90.00');
    const reference = processedReference(Kind.BET, { amount: '10.00' });
    const rollback = wager(Kind.ROLLBACK, {
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

    const result = apply(rollback, target, { reference });
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('100.00');
    expect(result.ledgerEntry?.direction).toBe('CREDIT');
  });

  test.each([Kind.WIN, Kind.REFUND])('ROLLBACK reverses a %s credit by debiting', (kind) => {
    const target = wallet('100.00');
    const reference = processedReference(kind, { amount: '10.00' });
    const rollback = wager(Kind.ROLLBACK, {
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

    const result = apply(rollback, target, { reference });
    expect(result.status).toBe(Status.PROCESSED);
    expect(result.balance?.toString()).toBe('90.00');
    expect(result.ledgerEntry?.direction).toBe('DEBIT');
  });

  test('rejects a rollback that would overdraw with the dedicated failure code', () => {
    const target = wallet('5.00');
    const reference = processedReference(Kind.WIN, { amount: '10.00' });
    const rollback = wager(Kind.ROLLBACK, {
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });
    const result = apply(rollback, target, { reference });

    expect(result).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.REVERSAL_WOULD_OVERDRAW,
    });
    expect(target.balance.toString()).toBe('5.00');
  });
});

describe('WagerRules reference validation', () => {
  test('moves a transaction with a missing required reference to PENDING_REFERENCE', () => {
    const transaction = wager(Kind.REFUND, { referenceExternalTransactionId: 'missing' });
    expect(apply(transaction, wallet())).toEqual({ status: Status.PENDING_REFERENCE });
    expect(transaction.status).toBe(Status.PENDING_REFERENCE);
  });

  test.each([
    ['provider', { providerId: 'different-provider' }],
    ['player', { playerId: 'different-player' }],
    ['wallet', { walletId: 'different-wallet' }],
    ['round', { roundId: 'different-round' }],
  ])('rejects a reference from a different %s', (_field, override) => {
    const reference = processedReference(Kind.BET, override);
    const transaction = wager(Kind.REFUND, {
      referenceExternalTransactionId: reference.externalTransactionId,
    });
    const result = apply(transaction, wallet(), { reference });
    expect(result).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.REFERENCE_MISMATCH,
    });
  });

    test('rejects a reference whose external id does not match', () => {
    const reference = processedReference(Kind.BET);
    const mismatchedId = wager(Kind.REFUND, { referenceExternalTransactionId: 'other-id' });
    expect(apply(mismatchedId, wallet(), { reference })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.REFERENCE_MISMATCH,
    });
  });

  test('keeps a reversal pending while its reference is still pending', () => {
    const pendingRef = wager(Kind.BET, { id: 'pending-ref' });
    const refund = wager(Kind.REFUND, {
      id: 'refund-on-pending',
      referenceExternalTransactionId: pendingRef.externalTransactionId,
    });
    expect(apply(refund, wallet(), { reference: pendingRef })).toEqual({
      status: Status.PENDING_REFERENCE,
    });
    expect(refund.status).toBe(Status.PENDING_REFERENCE);
  });

  test('rejects a reversal whose reference was rejected', () => {
    const rejectedRef = wager(Kind.BET, { id: 'rejected-ref' });
    rejectedRef.reject(FailureCode.INSUFFICIENT_FUNDS);
    const refund = wager(Kind.REFUND, {
      id: 'refund-on-rejected',
      referenceExternalTransactionId: rejectedRef.externalTransactionId,
    });
    expect(apply(refund, wallet(), { reference: rejectedRef })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.REFERENCE_NOT_PROCESSED,
    });
  });

  test('rejects reference currency and amount mismatches', () => {
    const usdReference = processedReference(Kind.BET, { currency: 'USD' });
    const usdRefund = wager(Kind.REFUND, {
      currency: 'BRL',
      referenceExternalTransactionId: usdReference.externalTransactionId,
    });
    expect(apply(usdRefund, wallet(), { reference: usdReference })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.CURRENCY_MISMATCH,
    });

    const reference = processedReference(Kind.BET, { amount: '11.00' });
    const refund = wager(Kind.REFUND, {
      amount: '10.00',
      referenceExternalTransactionId: reference.externalTransactionId,
    });
    expect(apply(refund, wallet(), { reference })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.AMOUNT_MISMATCH,
    });
  });

  test('applies reference kind restrictions for WIN, REFUND, and ROLLBACK', () => {
    const loss = processedReference(Kind.LOSS);
    const win = wager(Kind.WIN, {
      referenceExternalTransactionId: loss.externalTransactionId,
    });
    expect(apply(win, wallet(), { reference: loss })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.INVALID_REFERENCE_KIND,
    });

    const winReference = processedReference(Kind.WIN);
    const refund = wager(Kind.REFUND, {
      referenceExternalTransactionId: winReference.externalTransactionId,
    });
    expect(apply(refund, wallet(), { reference: winReference })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.INVALID_REFERENCE_KIND,
    });

    const rollbackLoss = wager(Kind.ROLLBACK, {
      referenceExternalTransactionId: loss.externalTransactionId,
    });
    expect(apply(rollbackLoss, wallet(), { reference: loss })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.INVALID_REFERENCE_KIND,
    });
  });
});

describe('WagerRules wallet validation and repeat processing', () => {
  test('rejects a missing wallet and a currency mismatch', () => {
    const transaction = wager(Kind.BET);
    expect(apply(transaction, wallet('100.00', 'another-wallet'))).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.WALLET_NOT_FOUND,
    });

    const usd = wager(Kind.BET, { currency: 'USD' });
    expect(apply(usd, wallet())).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.CURRENCY_MISMATCH,
    });
  });

  test('rejects applying an already terminal transaction', () => {
    const transaction = wager(Kind.BET);
    apply(transaction, wallet());
    expect(() => apply(transaction, wallet())).toThrow(InvalidTransactionStateError);
  });

  test('ROLLBACK itself can only reverse a reference once', () => {
    const reference = processedReference(Kind.WIN);
    const rollback = wager(Kind.ROLLBACK, {
      referenceExternalTransactionId: reference.externalTransactionId,
    });

    expect(apply(rollback, wallet('100.00'), {
      reference,
      reversedKinds: [Kind.ROLLBACK],
    })).toEqual({
      status: Status.REJECTED,
      failureCode: FailureCode.REFERENCE_ALREADY_REVERSED,
    });
  });
});
