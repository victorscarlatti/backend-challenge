import { Migration } from '@mikro-orm/migrations';

export class Migration20261203014000 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE wallets (
        id uuid NOT NULL,
        player_id uuid NOT NULL,
        balance numeric(19,2) NOT NULL,
        currency char(3) NOT NULL,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT wallets_pkey PRIMARY KEY (id),
        CONSTRAINT wallets_player_currency_unique UNIQUE (player_id, currency),
        CONSTRAINT wallets_id_currency_unique UNIQUE (id, currency),
        CONSTRAINT wallets_id_player_currency_unique UNIQUE (id, player_id, currency),
        CONSTRAINT wallets_balance_nonnegative CHECK (balance >= 0),
        CONSTRAINT wallets_version_min CHECK (version >= 1)
      );
      COMMENT ON CONSTRAINT wallets_pkey ON wallets IS 'Stable identifier for wallet references.';
      COMMENT ON CONSTRAINT wallets_player_currency_unique ON wallets IS 'A player has at most one wallet per currency.';
      COMMENT ON CONSTRAINT wallets_id_currency_unique ON wallets IS 'Supports wallet and currency foreign keys.';
      COMMENT ON CONSTRAINT wallets_id_player_currency_unique ON wallets IS 'Supports wallet, player, and currency foreign keys.';
      COMMENT ON CONSTRAINT wallets_balance_nonnegative ON wallets IS 'Wallet balances must never be negative.';
      COMMENT ON CONSTRAINT wallets_version_min ON wallets IS 'Wallet versions start at one.';
    `);

    this.addSql(`
      CREATE TABLE wager_transactions (
        id uuid NOT NULL,
        provider_id varchar(128) NOT NULL,
        external_transaction_id varchar(255) NOT NULL,
        idempotency_key varchar(255) NOT NULL,
        payload_hash varchar(64) NOT NULL,
        wallet_id uuid NOT NULL,
        player_id uuid NOT NULL,
        round_id varchar(255) NOT NULL,
        game_id varchar(255) NOT NULL,
        kind varchar(32) NOT NULL,
        amount numeric(19,2) NOT NULL,
        currency char(3) NOT NULL,
        status varchar(32) NOT NULL,
        reference_external_transaction_id varchar(255) NULL,
        reference_transaction_id uuid NULL,
        failure_code varchar(64) NULL,
        created_at timestamptz NOT NULL,
        processed_at timestamptz NULL,
        reference_attempts integer NOT NULL DEFAULT 0,
        next_reference_attempt_at timestamptz NULL,
        reference_expires_at timestamptz NULL,
        CONSTRAINT wager_transactions_pkey PRIMARY KEY (id),
        CONSTRAINT wager_transactions_provider_external_unique UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT wager_transactions_idempotency_unique UNIQUE (idempotency_key),
        CONSTRAINT wager_transactions_id_wallet_currency_unique UNIQUE (id, wallet_id, currency),
        CONSTRAINT wager_transactions_scope_unique
          UNIQUE (id, provider_id, player_id, wallet_id, currency, round_id),
        CONSTRAINT wager_transactions_wallet_fk
          FOREIGN KEY (wallet_id) REFERENCES wallets (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wager_transactions_wallet_currency_fk
          FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wager_transactions_wallet_player_currency_fk
          FOREIGN KEY (wallet_id, player_id, currency)
          REFERENCES wallets (id, player_id, currency) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wager_transactions_reference_fk
          FOREIGN KEY (reference_transaction_id) REFERENCES wager_transactions (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wager_transactions_reference_scope_fk
          FOREIGN KEY (reference_transaction_id, provider_id, player_id, wallet_id, currency, round_id)
          REFERENCES wager_transactions (id, provider_id, player_id, wallet_id, currency, round_id)
          ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wager_transactions_amount_positive CHECK (amount > 0),
        CONSTRAINT wager_transactions_status_valid
          CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        CONSTRAINT wager_transactions_kind_valid
          CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT wager_transactions_reference_attempts_nonnegative CHECK (reference_attempts >= 0),
        CONSTRAINT wager_transactions_reversal_external_reference_required
          CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT wager_transactions_processed_reversal_reference_required
          CHECK (
            status <> 'PROCESSED'
            OR kind NOT IN ('REFUND', 'ROLLBACK')
            OR reference_transaction_id IS NOT NULL
          )
      );
      COMMENT ON CONSTRAINT wager_transactions_pkey ON wager_transactions IS 'Stable transaction identifier for references.';
      COMMENT ON CONSTRAINT wager_transactions_provider_external_unique ON wager_transactions IS 'Prevents duplicate provider transaction identifiers.';
      COMMENT ON CONSTRAINT wager_transactions_idempotency_unique ON wager_transactions IS 'Enforces persistent idempotency.';
      COMMENT ON CONSTRAINT wager_transactions_id_wallet_currency_unique ON wager_transactions IS 'Supports ledger transaction and wallet consistency.';
      COMMENT ON CONSTRAINT wager_transactions_scope_unique ON wager_transactions IS 'Supports references within the same provider, player, wallet, currency, and round.';
      COMMENT ON CONSTRAINT wager_transactions_wallet_fk ON wager_transactions IS 'Transaction must reference an existing wallet.';
      COMMENT ON CONSTRAINT wager_transactions_wallet_currency_fk ON wager_transactions IS 'Transaction wallet and currency must exist together.';
      COMMENT ON CONSTRAINT wager_transactions_wallet_player_currency_fk ON wager_transactions IS 'Transaction player and currency must match its wallet.';
      COMMENT ON CONSTRAINT wager_transactions_reference_fk ON wager_transactions IS 'Referenced transaction must exist.';
      COMMENT ON CONSTRAINT wager_transactions_reference_scope_fk ON wager_transactions IS 'References must remain within the same provider, player, wallet, currency, and round.';
      COMMENT ON CONSTRAINT wager_transactions_amount_positive ON wager_transactions IS 'Wager transaction amounts must be positive.';
      COMMENT ON CONSTRAINT wager_transactions_status_valid ON wager_transactions IS 'Restricts transactions to known lifecycle states.';
      COMMENT ON CONSTRAINT wager_transactions_kind_valid ON wager_transactions IS 'Restricts transactions to supported operation kinds.';
      COMMENT ON CONSTRAINT wager_transactions_reference_attempts_nonnegative ON wager_transactions IS 'Reference retry count cannot be negative.';
      COMMENT ON CONSTRAINT wager_transactions_reversal_external_reference_required ON wager_transactions IS 'Refunds and rollbacks must identify an external reference.';
      COMMENT ON CONSTRAINT wager_transactions_processed_reversal_reference_required ON wager_transactions IS 'Processed reversals must resolve to a stored transaction.';

      CREATE UNIQUE INDEX wager_transactions_one_processed_reversal_per_reference_idx
        ON wager_transactions (reference_transaction_id)
        WHERE status = 'PROCESSED'
          AND kind IN ('REFUND', 'ROLLBACK')
          AND reference_transaction_id IS NOT NULL;
      COMMENT ON INDEX wager_transactions_one_processed_reversal_per_reference_idx
        IS 'A reference can be successfully reversed only once across reversal kinds.';

      CREATE INDEX wager_transactions_pending_reference_due_idx
        ON wager_transactions (next_reference_attempt_at)
        WHERE status = 'PENDING_REFERENCE';
      COMMENT ON INDEX wager_transactions_pending_reference_due_idx
        IS 'Finds transactions waiting for reference retry.';
    `);

    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id uuid NOT NULL,
        wallet_id uuid NOT NULL,
        transaction_id uuid NOT NULL,
        direction varchar(16) NOT NULL,
        amount numeric(19,2) NOT NULL,
        currency char(3) NOT NULL,
        balance_before numeric(19,2) NOT NULL,
        balance_after numeric(19,2) NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT wallet_ledger_entries_pkey PRIMARY KEY (id),
        CONSTRAINT wallet_ledger_entries_wallet_transaction_unique UNIQUE (wallet_id, transaction_id),
        CONSTRAINT wallet_ledger_entries_wallet_fk
          FOREIGN KEY (wallet_id) REFERENCES wallets (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wallet_ledger_entries_wallet_currency_fk
          FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wallet_ledger_entries_transaction_fk
          FOREIGN KEY (transaction_id) REFERENCES wager_transactions (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wallet_ledger_entries_transaction_wallet_currency_fk
          FOREIGN KEY (transaction_id, wallet_id, currency)
          REFERENCES wager_transactions (id, wallet_id, currency) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT wallet_ledger_entries_amount_positive CHECK (amount > 0),
        CONSTRAINT wallet_ledger_entries_direction_valid CHECK (direction IN ('DEBIT', 'CREDIT')),
        CONSTRAINT wallet_ledger_entries_balances_nonnegative
          CHECK (balance_before >= 0 AND balance_after >= 0),
        CONSTRAINT wallet_ledger_entries_balance_matches_direction CHECK (
          (direction = 'DEBIT' AND balance_after = balance_before - amount)
          OR (direction = 'CREDIT' AND balance_after = balance_before + amount)
        )
      );
      COMMENT ON CONSTRAINT wallet_ledger_entries_pkey ON wallet_ledger_entries IS 'Stable identifier for immutable ledger entries.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_wallet_transaction_unique ON wallet_ledger_entries IS 'One ledger entry per transaction and wallet.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_wallet_fk ON wallet_ledger_entries IS 'Ledger entry must reference an existing wallet.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_wallet_currency_fk ON wallet_ledger_entries IS 'Ledger currency must match its wallet.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_transaction_fk ON wallet_ledger_entries IS 'Ledger entry must reference an existing wager transaction.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_transaction_wallet_currency_fk ON wallet_ledger_entries IS 'Ledger transaction must belong to the same wallet and currency.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_amount_positive ON wallet_ledger_entries IS 'Ledger movements must have a positive amount.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_direction_valid ON wallet_ledger_entries IS 'Restricts ledger direction to debit or credit.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_balances_nonnegative ON wallet_ledger_entries IS 'Ledger balances cannot be negative.';
      COMMENT ON CONSTRAINT wallet_ledger_entries_balance_matches_direction ON wallet_ledger_entries IS 'Enforces balance arithmetic for each ledger entry.';

      CREATE FUNCTION prevent_wallet_ledger_entry_mutation() RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          RAISE EXCEPTION 'wallet_ledger_entries are immutable';
          RETURN NULL;
        END;
        $$;
      COMMENT ON FUNCTION prevent_wallet_ledger_entry_mutation() IS 'Prevents updates and deletes of financial ledger entries.';

      CREATE TRIGGER wallet_ledger_entries_immutable
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION prevent_wallet_ledger_entry_mutation();
    `);

    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name varchar(128) NOT NULL,
        message_id varchar(255) NOT NULL,
        payload_hash varchar(64) NOT NULL,
        received_at timestamptz NOT NULL,
        processed_at timestamptz NULL,
        CONSTRAINT inbox_messages_pkey PRIMARY KEY (consumer_name, message_id)
      );
      COMMENT ON CONSTRAINT inbox_messages_pkey ON inbox_messages IS 'Deduplicates deliveries per consumer and message.';
    `);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id uuid NOT NULL,
        aggregate_id uuid NOT NULL,
        wallet_aggregate_id uuid NULL,
        wager_transaction_aggregate_id uuid NULL,
        event_type varchar(128) NOT NULL,
        payload jsonb NOT NULL,
        occurred_at timestamptz NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NULL,
        published_at timestamptz NULL,
        CONSTRAINT outbox_messages_pkey PRIMARY KEY (id),
        CONSTRAINT outbox_messages_wallet_aggregate_fk
          FOREIGN KEY (wallet_aggregate_id) REFERENCES wallets (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT outbox_messages_wager_aggregate_fk
          FOREIGN KEY (wager_transaction_aggregate_id) REFERENCES wager_transactions (id) ON UPDATE CASCADE ON DELETE RESTRICT,
        CONSTRAINT outbox_messages_aggregate_matches_relation
          CHECK (
            (wallet_aggregate_id IS NOT NULL AND wager_transaction_aggregate_id IS NULL AND aggregate_id = wallet_aggregate_id)
            OR (wallet_aggregate_id IS NULL AND wager_transaction_aggregate_id IS NOT NULL AND aggregate_id = wager_transaction_aggregate_id)
          ),
        CONSTRAINT outbox_messages_attempts_nonnegative CHECK (attempts >= 0)
      );
      COMMENT ON CONSTRAINT outbox_messages_pkey ON outbox_messages IS 'Stable identifier for an event in the outbox.';
      COMMENT ON CONSTRAINT outbox_messages_wallet_aggregate_fk ON outbox_messages IS 'Wallet aggregate must exist while its event is pending.';
      COMMENT ON CONSTRAINT outbox_messages_wager_aggregate_fk ON outbox_messages IS 'Wager aggregate must exist while its event is pending.';
      COMMENT ON CONSTRAINT outbox_messages_aggregate_matches_relation ON outbox_messages IS 'Each event references exactly one matching aggregate.';
      COMMENT ON CONSTRAINT outbox_messages_attempts_nonnegative ON outbox_messages IS 'Outbox retry count cannot be negative.';

      CREATE INDEX outbox_messages_pending_retry_idx
        ON outbox_messages (next_attempt_at)
        WHERE published_at IS NULL;
      COMMENT ON INDEX outbox_messages_pending_retry_idx
        IS 'Finds unpublished events ready for retry.';
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS outbox_messages;');
    this.addSql('DROP TABLE IF EXISTS inbox_messages;');
    this.addSql('DROP TRIGGER IF EXISTS wallet_ledger_entries_immutable ON wallet_ledger_entries;');
    this.addSql('DROP TABLE IF EXISTS wallet_ledger_entries;');
    this.addSql('DROP FUNCTION IF EXISTS prevent_wallet_ledger_entry_mutation();');
    this.addSql('DROP TABLE IF EXISTS wager_transactions;');
    this.addSql('DROP TABLE IF EXISTS wallets;');
  }
}
