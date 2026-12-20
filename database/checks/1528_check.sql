-- 1528_check.sql (read-only)
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM pg_proc WHERE proname = 'enforce_invoice_state' AND pronamespace = 'public'::regnamespace)
  THEN 'ok' ELSE 'WRONG: function enforce_invoice_state is missing' END AS a_function;

SELECT CASE WHEN EXISTS (
  SELECT 1 FROM pg_trigger
   WHERE tgrelid = 'public.invoices'::regclass AND tgname = 'enforce_invoice_state'
     AND tgenabled = 'O' AND tgtype = 31)
  THEN 'ok' ELSE 'WRONG: trigger missing, disabled, or not covering insert, update and delete' END AS b_trigger;

SELECT CASE WHEN (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.invoices'::regclass AND NOT tgisinternal) = 1
  THEN 'ok' ELSE 'WRONG: invoices should have exactly one user trigger' END AS c_only_trigger;

SELECT CASE WHEN (SELECT count(*) FROM invoices WHERE issued_at IS NOT NULL
                   AND (status NOT IN ('sent','partially_paid','paid','cancelled')
                        OR amount_paid IS DISTINCT FROM (SELECT COALESCE(SUM(p.amount),0) FROM invoice_payments p WHERE p.invoice_id = invoices.id AND p.status = 'recorded'))) = 0
  THEN 'ok' ELSE 'WRONG: some issued invoices already break the rules the guard enforces' END AS d_existing_rows;
