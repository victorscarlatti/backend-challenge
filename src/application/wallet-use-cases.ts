import { createHash, randomUUID } from 'node:crypto';
import { EntityManager } from '@mikro-orm/core';
import { Inject, Injectable } from '@nestjs/common';
import {
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from '../domain/messaging/events';
import { OutboxMessage } from '../domain/messaging/outbox-message';
import { Money } from '../domain/money/money';
import { WagerTransaction } from '../domain/wagering/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../domain/wallet/wallet-ledger-entry';
import { Wallet } from '../domain/wallet/wallet';
import {
  OutboxMessageEntity,
  WalletEntity,
  WalletLedgerEntryEntity,
  WagerTransactionEntity,
} from '../infrastructure/persistence/entities';
import { getDatabaseErrorDetails } from './database-errors';
import { InvalidWalletRequestError } from './errors';

export interface CreatedWallet {
  id: string;
  playerId: string;
  balance: ReturnType<Money['toJSON']>;
  version: number;
}

export type CreateWalletResult = CreatedWallet | { type: 'DUPLICATE_WALLET' };

@Injectable()
export class CreateWalletUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(body: unknown): Promise<CreateWalletResult> {
    const request = validateWalletRequest(body);
    const now = new Date();
    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: request.playerId,
      initialBalance: request.initialBalance,
      createdAt: now,
    });

    try {
      await this.entityManager.transactional(async (em) => {
        const walletEntity = WalletEntity.fromDomain(wallet);
        em.persist(walletEntity);

        if (request.initialBalance.isPositive()) {
          const transactionId = randomUUID();
          const openingTransaction = WagerTransaction.createOpening({
            id: transactionId,
            providerId: 'internal',
            externalTransactionId: `wallet-opening:${wallet.id}`,
            idempotencyKey: `wallet-opening:${wallet.id}`,
            payloadHash: createHash('sha256')
              .update(JSON.stringify({ walletId: wallet.id, money: request.initialBalance.toJSON() }))
              .digest('hex'),
            walletId: wallet.id,
            playerId: wallet.playerId,
            roundId: 'wallet-opening',
            gameId: 'wallet-opening',
            money: request.initialBalance,
            createdAt: now,
          });
          openingTransaction.markProcessed(undefined, now);
          const transactionEntity = WagerTransactionEntity.fromDomain(
            openingTransaction,
            walletEntity,
          );
          transactionEntity.balanceAfterAmount = wallet.balance.toString();
          const ledgerEntry = WalletLedgerEntry.create({
            id: randomUUID(),
            walletId: wallet.id,
            transactionId,
            direction: LedgerDirection.CREDIT,
            money: request.initialBalance,
            balanceBefore: Money.zero(wallet.currency),
            balanceAfter: wallet.balance,
            createdAt: now,
          });
          const ledgerEntity = WalletLedgerEntryEntity.fromDomain(
            ledgerEntry,
            walletEntity,
            transactionEntity,
          );

          em.persist(transactionEntity);
          em.persist(ledgerEntity);
          em.persist(OutboxMessageEntity.fromDomain(
            OutboxMessage.enqueue(WagerTransactionProcessed.from(
              openingTransaction,
              wallet.balance.toJSON(),
              {
                eventId: randomUUID(),
                correlationId: wallet.id,
                causationId: wallet.id,
                occurredAt: now,
              },
            )),
            { type: 'wagerTransaction', entity: transactionEntity },
          ));
          em.persist(OutboxMessageEntity.fromDomain(
            OutboxMessage.enqueue(WalletBalanceChanged.from(
              wallet,
              ledgerEntry,
              {
                eventId: randomUUID(),
                correlationId: wallet.id,
                causationId: transactionId,
                occurredAt: now,
              },
            )),
            { type: 'wallet', entity: walletEntity },
          ));
        }

        await em.flush();
      });
    } catch (error) {
      const details = getDatabaseErrorDetails(error);
      if (
        details.code === '23505'
        && details.constraint === 'wallets_player_currency_unique'
      ) {
        return { type: 'DUPLICATE_WALLET' };
      }
      throw error;
    }

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}

@Injectable()
export class GetWalletUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(id: string): Promise<Wallet | null> {
    const entity = await this.entityManager.findOne(WalletEntity, { id });
    return entity?.toDomain() ?? null;
  }
}

export interface WagerTransactionDetails {
  transaction: WagerTransaction;
  balanceAfter: ReturnType<Money['toJSON']> | null;
}

@Injectable()
export class GetWagerTransactionUseCase {
  constructor(
    @Inject(EntityManager)
    private readonly entityManager: EntityManager,
  ) { }

  async execute(id: string): Promise<WagerTransactionDetails | null> {
    const entity = await this.entityManager.findOne(
      WagerTransactionEntity,
      { id },
      { populate: ['wallet', 'referenceTransaction'] },
    );
    if (!entity) {
      return null;
    }
    return {
      transaction: entity.toDomain(),
      balanceAfter: entity.balanceAfterAmount === null
        ? null
        : Money.from({
          amount: entity.balanceAfterAmount,
          currency: entity.currency.trim(),
        }).toJSON(),
    };
  }
}

function validateWalletRequest(body: unknown): {
  playerId: string;
  initialBalance: Money;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidWalletRequestError('Request body must be an object');
  }
  const request = body as Record<string, unknown>;
  if (
    typeof request.playerId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.playerId)
  ) {
    throw new InvalidWalletRequestError('playerId must be a UUID');
  }
  if (typeof request.initialBalance !== 'object'
    || request.initialBalance === null
    || Array.isArray(request.initialBalance)) {
    throw new InvalidWalletRequestError('initialBalance must be a money object');
  }

  const initialBalance = request.initialBalance as Record<string, unknown>;
  if (
    typeof initialBalance.amount !== 'string'
    || typeof initialBalance.currency !== 'string'
  ) {
    throw new InvalidWalletRequestError('initialBalance requires string amount and currency');
  }

  try {
    return {
      playerId: request.playerId,
      initialBalance: Money.from({
        amount: initialBalance.amount,
        currency: initialBalance.currency,
      }),
    };
  } catch (error) {
    throw new InvalidWalletRequestError(
      error instanceof Error ? error.message : 'initialBalance is invalid',
    );
  }
}
