-- Migration 1524: add wallet_id to journal_entry_lines
--
-- Structural fix for the wallet/GL-account ambiguity confirmed in the
-- Sep 2026 audit (Part 2.4): sync_wallet_balance_from_journal() had no way
-- to know WHICH wallet a journal line belonged to when >1 wallet shares one
-- gl_account_id -- it guessed via an unordered LIMIT 1. Live test (vendor
-- payment 238209e7-...) confirmed this landed on the wrong wallet in
-- practice. This column lets every caller declare the wallet explicitly,
-- removing the guess.
--
-- Nullable: most lines (revenue, COGS, AP, discounts) have no wallet at
-- all. Only asset-side lines that move a specific cash/bank/mobile-money
-- wallet's balance need to set this.
--
-- No backfill: the only historical rows sitting on an ambiguous account
-- (9 wallet_transactions, confirmed 2026-09-21) belong exclusively to the
-- "Verification Test" business (test fixtures). Backfill was explicitly
-- declined. This migration is forward-only.

ALTER TABLE journal_entry_lines
  ADD COLUMN wallet_id UUID REFERENCES money_wallets(id);

CREATE INDEX idx_journal_entry_lines_wallet_id
  ON journal_entry_lines(wallet_id)
  WHERE wallet_id IS NOT NULL;
