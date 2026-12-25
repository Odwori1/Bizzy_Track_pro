ALTER TABLE purchase_orders DROP CONSTRAINT purchase_orders_status_check;
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_status_check
  CHECK (status IN ('draft','sent','confirmed','partially_received','received','cancelled'));
ALTER TABLE purchase_orders
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_journal_entry_id uuid REFERENCES journal_entries(id),
  ADD COLUMN cancel_reason text;
CREATE TABLE purchase_order_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  amount numeric(15,2) NOT NULL CHECK (amount >= 0),
  journal_entry_id uuid REFERENCES journal_entries(id),
  idempotency_key varchar(100),
  received_by uuid REFERENCES users(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key)
);
CREATE INDEX purchase_order_receipts_order ON purchase_order_receipts (purchase_order_id);
ALTER TABLE purchase_order_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_order_receipts_isolation ON purchase_order_receipts
  USING (business_id = current_setting('app.current_business_id')::uuid);
GRANT SELECT, INSERT ON purchase_order_receipts TO bizzytrack_user;
