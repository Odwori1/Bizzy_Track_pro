SELECT CASE WHEN count(*) = 2 THEN 'ok' ELSE 'WRONG' END AS per_business_numbers FROM pg_constraint
 WHERE conname IN ('purchase_orders_business_po_number_key','vendor_payments_business_number_key');
SELECT CASE WHEN count(*) = 0 THEN 'ok' ELSE 'WRONG' END AS old_platform_wide_numbers_gone FROM pg_constraint
 WHERE conname IN ('purchase_orders_po_number_key','vendor_payments_payment_number_unique');
SELECT CASE WHEN count(*) = 1 THEN 'ok' ELSE 'WRONG' END AS idempotency_column FROM information_schema.columns
 WHERE table_name = 'vendor_payments' AND column_name = 'idempotency_key';
