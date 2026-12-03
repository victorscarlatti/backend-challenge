import { FailureCode } from '../failure-code';
import { Money } from '../money/money';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { InvalidTransactionStateError, InvalidWagerTransactionError } from './errors';

export enum WagerTransactionKind {
  OPENING = 'OPENING',
  BET = 'BET',
  WIN = 'WIN',
  LOSS = 'LOSS',
  REFUND = 'REFUND',
  ROLLBACK = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  PENDING = 'PENDING',
  PENDING_REFERENCE = 'PENDING_REFERENCE',
  PROCESSED = 'PROCESSED',
  REJECTED = 'REJECTED',
  FAILED = 'FAILED',
}

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt?: Date;
}

export interface WagerTransactionState extends Omit<CreateWagerTransactionProps, 'createdAt'> {
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
  referenceAttempts?: number;
  nextReferenceAttemptAt?: Date;
  referenceExpiresAt?: Date;
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    private readonly createdAtTimestamp: number,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAtTimestamp: number | undefined,
    private referenceAttemptsCount: number,
    private nextReferenceAttemptAtTimestamp: number | undefined,
    private referenceExpiresAtTimestamp: number | undefined,
  ) { }

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.OPENING) {
      throw new InvalidWagerTransactionError('OPENING transactions cannot be created from external input');
    }
    this.validateProps(props);
    return this.construct(props, WagerTransactionStatus.PENDING);
  }

  static createOpening(props: Omit<CreateWagerTransactionProps, 'kind' | 'referenceExternalTransactionId'>): WagerTransaction {
    this.validateProps({ ...props, kind: WagerTransactionKind.OPENING });
    return this.construct({ ...props, kind: WagerTransactionKind.OPENING }, WagerTransactionStatus.PENDING);
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    const transaction = new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt.getTime(),
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt?.getTime(),
      state.referenceAttempts ?? 0,
      state.nextReferenceAttemptAt?.getTime(),
      state.referenceExpiresAt?.getTime(),
    );
    return transaction;
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get createdAt(): Date {
    return new Date(this.createdAtTimestamp);
  }

  get processedAt(): Date | undefined {
    return this._processedAtTimestamp === undefined
      ? undefined
      : new Date(this._processedAtTimestamp);
  }

  get referenceAttempts(): number {
    return this.referenceAttemptsCount;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this.nextReferenceAttemptAtTimestamp === undefined
      ? undefined
      : new Date(this.nextReferenceAttemptAtTimestamp);
  }

  get referenceExpiresAt(): Date | undefined {
    return this.referenceExpiresAtTimestamp === undefined
      ? undefined
      : new Date(this.referenceExpiresAtTimestamp);
  }

  recordReferenceAttempt(nextAttemptAt: Date | undefined): void {
    if (this._status !== WagerTransactionStatus.PENDING_REFERENCE) {
      throw new InvalidTransactionStateError(
        `Cannot retry reference lookup for ${this._status} transaction`,
      );
    }
    if (nextAttemptAt !== undefined) {
      this.assertValidDate(nextAttemptAt);
    }
    this.referenceAttemptsCount += 1;
    this.nextReferenceAttemptAtTimestamp = nextAttemptAt?.getTime();
  }

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.assertTransitionAllowed('mark processed');
    this.assertCanTransitionFromPending();
    if (
      (this.requiresReference() || this.referenceExternalTransactionId !== undefined)
      && !referenceTransactionId
    ) {
      throw new InvalidTransactionStateError('A reference transaction is required to process this transaction');
    }
    this.assertValidDate(at);

    this._status = WagerTransactionStatus.PROCESSED;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAtTimestamp = at.getTime();
  }

  markPendingReference(): void {
    this.assertTransitionAllowed('mark pending reference');
    if (this._status !== WagerTransactionStatus.PENDING) {
      throw new InvalidTransactionStateError(
        `Cannot mark ${this._status} transaction as pending reference`,
      );
    }
    if (!this.requiresReference() && this.referenceExternalTransactionId === undefined) {
      throw new InvalidTransactionStateError(`${this.kind} does not require a reference`);
    }

    this._status = WagerTransactionStatus.PENDING_REFERENCE;
  }

  reject(code: FailureCode): void {
    this.assertTransitionAllowed('reject');
    this.assertCanTransitionFromPending();
    this._failureCode = code;
    this._status = WagerTransactionStatus.REJECTED;
  }

  fail(code: FailureCode): void {
    this.assertTransitionAllowed('fail');
    this.assertCanTransitionFromPending();
    this._failureCode = code;
    this._status = WagerTransactionStatus.FAILED;
  }

  isTerminal(): boolean {
    return this._status === WagerTransactionStatus.PROCESSED
      || this._status === WagerTransactionStatus.REJECTED
      || this._status === WagerTransactionStatus.FAILED;
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.LOSS;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.REFUND
      || this.kind === WagerTransactionKind.ROLLBACK;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.OPENING:
      case WagerTransactionKind.WIN:
      case WagerTransactionKind.REFUND:
        return LedgerDirection.CREDIT;
      case WagerTransactionKind.BET:
        return LedgerDirection.DEBIT;
      case WagerTransactionKind.LOSS:
        throw new InvalidWagerTransactionError('LOSS transactions do not produce ledger entries');
      case WagerTransactionKind.ROLLBACK:
        if (!reference) {
          throw new InvalidWagerTransactionError('ROLLBACK requires a reference to determine ledger direction');
        }
        return reference.ledgerDirectionFor() === LedgerDirection.DEBIT
          ? LedgerDirection.CREDIT
          : LedgerDirection.DEBIT;
    }
  }

  private static construct(
    props: CreateWagerTransactionProps,
    status: WagerTransactionStatus,
  ): WagerTransaction {
    const createdAt = props.createdAt ?? new Date();
    this.assertValidDate(createdAt);

    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      createdAt.getTime(),
      status,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
    );
  }

  private static validateProps(props: CreateWagerTransactionProps): void {
    const requiredFields: Array<[string, string]> = [
      ['id', props.id],
      ['providerId', props.providerId],
      ['externalTransactionId', props.externalTransactionId],
      ['idempotencyKey', props.idempotencyKey],
      ['payloadHash', props.payloadHash],
      ['walletId', props.walletId],
      ['playerId', props.playerId],
      ['roundId', props.roundId],
      ['gameId', props.gameId],
    ];
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError('Transaction amount must be greater than zero');
    }

    for (const [name, value] of requiredFields) {
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new InvalidWagerTransactionError(`${name} is required`);
      }
    }
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError('Transaction amount must be greater than zero');
    }
    if (!Object.values(WagerTransactionKind).includes(props.kind)) {
      throw new InvalidWagerTransactionError('Transaction kind is invalid');
    }
    if (
      (props.kind === WagerTransactionKind.REFUND || props.kind === WagerTransactionKind.ROLLBACK)
      && (typeof props.referenceExternalTransactionId !== 'string'
        || props.referenceExternalTransactionId.trim().length === 0)
    ) {
      throw new InvalidWagerTransactionError(`${props.kind} requires a reference transaction id`);
    }
    if (
      props.referenceExternalTransactionId !== undefined
      && props.referenceExternalTransactionId.trim().length === 0
    ) {
      throw new InvalidWagerTransactionError('Reference transaction id cannot be empty');
    }
  }

  private assertTransitionAllowed(action: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`Cannot ${action} terminal ${this._status} transaction`);
    }
  }

  private assertCanTransitionFromPending(): void {
    if (
      this._status !== WagerTransactionStatus.PENDING
      && this._status !== WagerTransactionStatus.PENDING_REFERENCE
    ) {
      throw new InvalidTransactionStateError(`Cannot transition transaction from ${this._status}`);
    }
  }

  private static assertValidDate(value: Date): void {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new InvalidWagerTransactionError('Transaction timestamp is invalid');
    }
  }

  private assertValidDate(value: Date): void {
    WagerTransaction.assertValidDate(value);
  }
}
