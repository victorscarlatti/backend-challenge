import { describe, expect, test } from 'bun:test';
import { FailureCode } from '../failure-code';
import { Money } from '../money/money';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { InvalidTransactionStateError, InvalidWagerTransactionError } from './errors';
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from './wager-transaction';

const money = (amount = '10.00'): Money => Money.from({ amount, currency: 'BRL' });

function create(kind = Kind.BET, referenceExternalTransactionId?: string): WagerTransaction {
  return WagerTransaction.create({
    id: 'transaction-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    idempotencyKey: 'key-1',
    payloadHash: 'hash-1',
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: money(),
    ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
  });
}

describe('WagerTransaction creation and queries', () => {
  test('starts in PENDING and OPENING can only use its internal factory', () => {
    expect(create().status).toBe(Status.PENDING);
    expect(() => create(Kind.OPENING)).toThrow(InvalidWagerTransactionError);
    expect(WagerTransaction.createOpening({
      id: 'opening-1',
      providerId: 'internal',
      externalTransactionId: 'opening-1',
      idempotencyKey: 'opening-1',
      payloadHash: 'opening-1',
      walletId: 'wallet-1',
      playerId: 'player-1',
      roundId: 'opening',
      gameId: 'internal',
      money: money(),
    }).kind).toBe(Kind.OPENING);
  });

  test.each([Kind.REFUND, Kind.ROLLBACK])('requires a reference for %s', (kind) => {
    expect(() => create(kind)).toThrow(InvalidWagerTransactionError);
    expect(create(kind, 'external-reference').requiresReference()).toBe(true);
  });

  test('identifies balance effects, references, payloads, and ledger directions', () => {
    const bet = create(Kind.BET);
    const win = create(Kind.WIN);
    const loss = create(Kind.LOSS);
    const refund = create(Kind.REFUND, 'bet-external');
    const rollback = create(Kind.ROLLBACK, 'win-external');

    expect(loss.affectsBalance()).toBe(false);
    expect(bet.affectsBalance()).toBe(true);
    expect(bet.matchesPayload('hash-1')).toBe(true);
    expect(bet.matchesPayload('different')).toBe(false);
    expect(bet.ledgerDirectionFor()).toBe(LedgerDirection.DEBIT);
    expect(win.ledgerDirectionFor()).toBe(LedgerDirection.CREDIT);
    expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.CREDIT);
    expect(() => loss.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
    expect(() => rollback.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
    expect(rollback.ledgerDirectionFor(win)).toBe(LedgerDirection.DEBIT);
    expect(rollback.ledgerDirectionFor(bet)).toBe(LedgerDirection.CREDIT);
  });
});

describe('WagerTransaction state transitions', () => {
  test('allows PENDING to transition to PROCESSED, REJECTED, PENDING_REFERENCE, or FAILED', () => {
    const processed = create();
    processed.markProcessed(undefined, new Date());
    expect(processed.status).toBe(Status.PROCESSED);
    expect(processed.isTerminal()).toBe(true);
    expect(processed.processedAt).toBeInstanceOf(Date);

    const rejected = create();
    rejected.reject(FailureCode.INSUFFICIENT_FUNDS);
    expect(rejected.status).toBe(Status.REJECTED);
    expect(rejected.failureCode).toBe(FailureCode.INSUFFICIENT_FUNDS);

    const pendingReference = create(Kind.REFUND, 'bet-1');
    pendingReference.markPendingReference();
    expect(pendingReference.status).toBe(Status.PENDING_REFERENCE);

    const failed = create();
    failed.fail(FailureCode.INVALID_TRANSACTION);
    expect(failed.status).toBe(Status.FAILED);
  });

  test('allows PENDING_REFERENCE to transition to PROCESSED, REJECTED, or FAILED', () => {
    const processed = create(Kind.REFUND, 'bet-1');
    processed.markPendingReference();
    processed.markProcessed('reference-id', new Date());
    expect(processed.status).toBe(Status.PROCESSED);
    expect(processed.referenceTransactionId).toBe('reference-id');

    const rejected = create(Kind.ROLLBACK, 'bet-1');
    rejected.markPendingReference();
    rejected.reject(FailureCode.REFERENCE_NOT_FOUND);
    expect(rejected.status).toBe(Status.REJECTED);

    const failed = create(Kind.REFUND, 'bet-1');
    failed.markPendingReference();
    failed.fail(FailureCode.INVALID_TRANSACTION);
    expect(failed.status).toBe(Status.FAILED);
  });

  test('tracks retry attempts only while waiting for a reference', () => {
    const pending = create(Kind.REFUND, 'bet-1');
    expect(() => pending.recordReferenceAttempt(new Date())).toThrow(InvalidTransactionStateError);

    pending.markPendingReference();
    const nextAttemptAt = new Date('2026-01-01T00:00:01.000Z');
    pending.recordReferenceAttempt(nextAttemptAt);
    expect(pending.referenceAttempts).toBe(1);
    expect(pending.nextReferenceAttemptAt).toEqual(nextAttemptAt);
    expect(() => pending.recordReferenceAttempt(new Date(Number.NaN)))
      .toThrow(InvalidWagerTransactionError);
  });

  test('rejects invalid nonterminal transitions', () => {
    expect(() => create().markPendingReference()).toThrow(InvalidTransactionStateError);
    const pendingReference = create(Kind.REFUND, 'bet-1');
    pendingReference.markPendingReference();
    expect(() => pendingReference.markPendingReference()).toThrow(InvalidTransactionStateError);

    const requiredReference = create(Kind.REFUND, 'bet-1');
    expect(() => requiredReference.markProcessed(undefined, new Date()))
      .toThrow(InvalidTransactionStateError);
  });

  test.each([
    ['PROCESSED', create(), (transaction: WagerTransaction) => transaction.markProcessed(undefined, new Date())],
    ['REJECTED', create(), (transaction: WagerTransaction) => transaction.reject(FailureCode.INVALID_TRANSACTION)],
    ['FAILED', create(), (transaction: WagerTransaction) => transaction.fail(FailureCode.INVALID_TRANSACTION)],
  ])('blocks every transition from terminal state %s', (_name, terminal, terminalTransition) => {
    terminalTransition(terminal);

    expect(() => terminalTransition(terminal)).toThrow(InvalidTransactionStateError);
    expect(() => terminal.markProcessed(undefined, new Date())).toThrow(InvalidTransactionStateError);
    expect(() => terminal.markPendingReference()).toThrow(InvalidTransactionStateError);
    expect(() => terminal.reject(FailureCode.INVALID_TRANSACTION)).toThrow(InvalidTransactionStateError);
    expect(() => terminal.fail(FailureCode.INVALID_TRANSACTION)).toThrow(InvalidTransactionStateError);
  });
});
