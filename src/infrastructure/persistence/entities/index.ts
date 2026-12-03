import { InboxMessageEntity } from './inbox-message.entity';
import { OutboxMessageEntity } from './outbox-message.entity';
import { WalletEntity } from './wallet.entity';
import { WalletLedgerEntryEntity } from './wallet-ledger-entry.entity';
import { WagerTransactionEntity } from './wager-transaction.entity';

export const entities = [
  WalletEntity,
  WagerTransactionEntity,
  WalletLedgerEntryEntity,
  InboxMessageEntity,
  OutboxMessageEntity,
];

export * from './inbox-message.entity';
export * from './outbox-message.entity';
export * from './wallet.entity';
export * from './wallet-ledger-entry.entity';
export * from './wager-transaction.entity';
