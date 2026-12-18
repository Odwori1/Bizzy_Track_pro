-- database/migrations/1526_invoice_payments_and_issue_tracking.sql
BEGIN;

CREATE TABLE invoice_payments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  invoice_id       uuid NOT NULL REFERENCES invoices(id),
  amount           numeric(15,2) NOT NULL CHECK (amount > 0),
  payment_method   varchar(30)   NOT NULL
                   CHECK (payment_method IN
                     ('cash','bank_transfer','credit_card','mobile_money','cheque','other')),
  payment_date     timestamptz   NOT NULL,
  wallet_id        uuid REFERENCES money_wallets(id),
  journal_entry_id uuid REFERENCES journal_entries(id),
  idempotency_key  varchar(100),
  status           varchar(20)   NOT NULL DEFAULT 'recorded'
                   CHECK (status IN ('recorded','voided')),
  notes            text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX idx_invoice_payments_invoice
  ON invoice_payments (business_id, invoice_id);
CREATE INDEX idx_invoice_payments_wallet
  ON invoice_payments (wallet_id) WHERE wallet_id IS NOT NULL;
CREATE UNIQUE INDEX uq_invoice_payments_idempotency
  ON invoice_payments (business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TRIGGER update_invoice_payments_updated_at
  BEFORE UPDATE ON invoice_payments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE invoice_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_payments FORCE  ROW LEVEL SECURITY;
CREATE POLICY invoice_payments_business_isolation ON invoice_payments
  FOR ALL USING (business_id = (current_setting('app.current_business_id'::text))::uuid);

-- no DELETE: payments are financial records, voided by status
GRANT SELECT, INSERT, UPDATE ON invoice_payments TO bizzytrack_user, bizzytrack_bootstrap;

ALTER TABLE invoices
  ADD COLUMN issued_at               timestamptz,
  ADD COLUMN issue_journal_entry_id  uuid REFERENCES journal_entries(id),
  ADD COLUMN cancelled_at            timestamptz,
  ADD COLUMN cancel_journal_entry_id uuid REFERENCES journal_entries(id);

ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
  CHECK (status::text IN ('draft','sent','partially_paid','paid','overdue','cancelled'));

-- Invoice VAT is now posted by the invoice issue entry (accrual). The old call
-- to post_tax_to_gl() filed 'sale' rows under the purchase branch and silently
-- failed. Everything else in this function is unchanged.
CREATE OR REPLACE FUNCTION public.trigger_auto_tax_posting()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    IF NEW.transaction_type = 'pos_sale' THEN
        UPDATE transaction_taxes
        SET is_posted_to_ledger = TRUE,
            journal_entry_id = (
                SELECT je.id
                FROM journal_entries je
                WHERE je.reference_type = 'pos_transaction'
                  AND je.reference_id = NEW.transaction_id::TEXT
                LIMIT 1
            ),
            updated_at = NOW()
        WHERE id = NEW.id;

        RAISE NOTICE 'POS transaction %: Tax already in main journal, skipping auto-posting', NEW.transaction_id;
        RETURN NEW;
    END IF;

    IF NEW.transaction_type = 'sale' THEN
        RETURN NEW;
    END IF;

    IF NEW.is_posted_to_ledger = FALSE AND NEW.transaction_date IS NOT NULL THEN
        PERFORM post_tax_to_gl(NEW.id, NEW.created_by);
    END IF;

    RETURN NEW;
END;
$function$;

COMMIT;
