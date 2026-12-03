import { Migration } from '@mikro-orm/migrations';

export class Migration20261203042100 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE wager_transactions
        ADD COLUMN balance_after numeric(19,2) NULL;
      COMMENT ON COLUMN wager_transactions.balance_after
        IS 'Balance observed when processing completed, preserved for idempotent replays.';
    `);
  }

  override down(): void {
    this.addSql('ALTER TABLE wager_transactions DROP COLUMN balance_after;');
  }
}
