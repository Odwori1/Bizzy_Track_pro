-- database/checks/1527_check.sql
-- Proves migration 1527. Run it INSIDE a transaction that you roll back:
--   BEGIN;  \i database/checks/1527_check.sql  ROLLBACK;
-- BEFORE the migration: the 150,000,000 update fails with "numeric field overflow" (red).
-- AFTER the migration:  it returns one row with the exact amounts (green).
-- Writes nothing permanent.

\pset pager off

\echo '--- 1. the five columns must all be numeric(15,2) after 1527'
SELECT table_name, column_name, numeric_precision AS prec, numeric_scale AS scale,
       CASE WHEN numeric_precision = 15 AND numeric_scale = 2 THEN 'ok' ELSE 'STILL NARROW' END AS status
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND (table_name, column_name) IN (
         ('invoice_line_items','unit_price'), ('invoice_line_items','total_price'),
         ('invoice_line_items','tax_amount'), ('discount_approvals','original_amount'),
         ('discount_approvals','requested_discount'))
 ORDER BY 1, 2;

\echo '--- 2. other money columns on invoice-related tables still narrower than 15 digits (information only)'
SELECT table_name, column_name, numeric_precision || ',' || numeric_scale AS type
  FROM information_schema.columns
 WHERE table_schema = 'public' AND data_type = 'numeric' AND numeric_precision < 15
   AND table_name IN ('invoices','invoice_line_items','invoice_payments','discount_approvals',
                      'discount_allocations','discount_allocation_lines','transaction_taxes','refunds')
 ORDER BY 1, 2;

\echo '--- 3. D7: a 150,000,000 line must store exactly (rolled back by the caller)'
UPDATE invoice_line_items
   SET quantity = 1, unit_price = 150000000.00
 WHERE id = (SELECT id FROM invoice_line_items LIMIT 1)
RETURNING unit_price, total_price, tax_amount;
