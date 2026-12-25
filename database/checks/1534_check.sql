SELECT CASE WHEN pg_get_constraintdef(oid) LIKE '%partially_received%' THEN 'ok' ELSE 'WRONG' END AS status_allowed
  FROM pg_constraint WHERE conname = 'purchase_orders_status_check';
SELECT CASE WHEN relrowsecurity AND relforcerowsecurity THEN 'ok' ELSE 'WRONG' END AS receipts_isolated
  FROM pg_class WHERE relname = 'purchase_order_receipts';
SELECT CASE WHEN has_table_privilege('bizzytrack_user', 'purchase_order_receipts', 'INSERT') THEN 'ok' ELSE 'WRONG' END AS app_can_write;
