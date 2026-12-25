-- PO and payment numbers are unique per business; payments get an idempotency key
ALTER TABLE purchase_orders DROP CONSTRAINT purchase_orders_po_number_key;
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_business_po_number_key UNIQUE (business_id, po_number);
ALTER TABLE vendor_payments DROP CONSTRAINT vendor_payments_payment_number_unique;
ALTER TABLE vendor_payments ADD CONSTRAINT vendor_payments_business_number_key UNIQUE (business_id, payment_number);
ALTER TABLE vendor_payments ADD COLUMN idempotency_key varchar(100);
CREATE UNIQUE INDEX vendor_payments_idempotency_key ON vendor_payments (business_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_constraint WHERE conname IN
      ('purchase_orders_business_po_number_key','vendor_payments_business_number_key')) <> 2 THEN
    RAISE EXCEPTION '1533 post-condition failed';
  END IF;
END $$;
