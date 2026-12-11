-- 1527_widen_invoice_money_columns.sql
-- v29.0 findings F-12 and F-56.
--
-- Problem: invoice_line_items.unit_price / total_price / tax_amount and
-- discount_approvals.original_amount / requested_discount are numeric(10,2),
-- so a single amount above 99,999,999.99 fails. UGX invoices exceed that.
--
-- total_price and tax_amount are STORED generated columns that depend on
-- unit_price, and PostgreSQL refuses to change the type of a column a
-- generated column uses. So: save the generated expressions, constraints and
-- indexes straight from the live catalog, drop the two generated columns,
-- widen unit_price, then re-create everything exactly as it was but numeric(15,2).
--
-- Nothing is hardcoded about the old definitions: they are read from the
-- catalog and re-applied, so this cannot silently change a rule.
-- Any surprise (extra generated column, dependent view) aborts the whole
-- migration with a message instead of guessing.
--
-- This file contains NO BEGIN/COMMIT. The caller supplies the transaction
-- (BEGIN ... ROLLBACK for the dry run, BEGIN ... COMMIT for the real run).

-- 1. Pre-flight --------------------------------------------------------------
DO $pre$
DECLARE
  v_gen_cols text;
  v_dependents text;
BEGIN
  IF to_regclass('public.invoice_line_items') IS NULL
     OR to_regclass('public.discount_approvals') IS NULL
     OR to_regclass('public.invoice_payments') IS NULL THEN
    RAISE EXCEPTION '1527 pre-flight: invoice_line_items, discount_approvals and invoice_payments must all exist';
  END IF;

  SELECT string_agg(a.attname, ',' ORDER BY a.attname) INTO v_gen_cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.invoice_line_items'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = 's';
  IF v_gen_cols IS DISTINCT FROM 'tax_amount,total_price' THEN
    RAISE EXCEPTION '1527 pre-flight: expected stored generated columns tax_amount,total_price on invoice_line_items but found: %',
      COALESCE(v_gen_cols, '(none)');
  END IF;

  -- Views or rules that read these tables would block the type change.
  SELECT string_agg(DISTINCT c.relname, ', ') INTO v_dependents
    FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid
    JOIN pg_class c ON c.oid = r.ev_class
   WHERE d.refobjid IN ('public.invoice_line_items'::regclass, 'public.discount_approvals'::regclass)
     AND c.oid NOT IN ('public.invoice_line_items'::regclass, 'public.discount_approvals'::regclass);
  IF v_dependents IS NOT NULL THEN
    RAISE EXCEPTION '1527 pre-flight: views/rules depend on these tables: %', v_dependents;
  END IF;
END
$pre$;

-- 2. Save what we are about to drop -----------------------------------------
CREATE TEMP TABLE _m1527_gen ON COMMIT DROP AS
SELECT a.attname::text AS col, pg_get_expr(d.adbin, d.adrelid) AS expr, a.attnotnull AS not_null,
       CASE a.attname WHEN 'total_price' THEN 1 ELSE 2 END AS ord
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = 'public.invoice_line_items'::regclass
   AND a.attgenerated = 's' AND NOT a.attisdropped;

CREATE TEMP TABLE _m1527_con ON COMMIT DROP AS
SELECT c.conname::text AS conname, pg_get_constraintdef(c.oid) AS def
  FROM pg_constraint c
 WHERE c.conrelid = 'public.invoice_line_items'::regclass
   AND c.contype = 'c'
   AND c.conkey && (SELECT array_agg(attnum) FROM pg_attribute
                     WHERE attrelid = c.conrelid AND attname IN ('total_price', 'tax_amount'));

CREATE TEMP TABLE _m1527_idx ON COMMIT DROP AS
SELECT pg_get_indexdef(i.indexrelid) AS def
  FROM pg_index i
 WHERE i.indrelid = 'public.invoice_line_items'::regclass
   AND i.indkey::int2[] && (SELECT array_agg(attnum) FROM pg_attribute
                             WHERE attrelid = i.indrelid AND attname IN ('total_price', 'tax_amount'))
   AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid);

-- 3. Drop the generated columns (constraints/indexes on them go with them) ----
ALTER TABLE public.invoice_line_items DROP COLUMN total_price;
ALTER TABLE public.invoice_line_items DROP COLUMN tax_amount;

-- 4. Widen the plain columns -------------------------------------------------
ALTER TABLE public.invoice_line_items ALTER COLUMN unit_price TYPE numeric(15,2);

ALTER TABLE public.discount_approvals
  ALTER COLUMN original_amount    TYPE numeric(15,2),
  ALTER COLUMN requested_discount TYPE numeric(15,2);

-- 5. Re-create the generated columns, constraints, indexes exactly as before --
DO $rebuild$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM _m1527_gen ORDER BY ord LOOP
    EXECUTE format(
      'ALTER TABLE public.invoice_line_items ADD COLUMN %I numeric(15,2) GENERATED ALWAYS AS (%s) STORED',
      r.col, r.expr);
    IF r.not_null THEN
      EXECUTE format('ALTER TABLE public.invoice_line_items ALTER COLUMN %I SET NOT NULL', r.col);
    END IF;
  END LOOP;

  FOR r IN SELECT * FROM _m1527_con LOOP
    EXECUTE format('ALTER TABLE public.invoice_line_items ADD CONSTRAINT %I %s', r.conname, r.def);
  END LOOP;

  FOR r IN SELECT * FROM _m1527_idx LOOP
    EXECUTE r.def;
  END LOOP;
END
$rebuild$;

-- 6. Payment reference (used by the payment flow in a later step) -------------
ALTER TABLE public.invoice_payments ADD COLUMN IF NOT EXISTS reference varchar(100);

-- 7. Post-conditions: fail the migration if anything is not as intended -------
DO $post$
DECLARE
  v_bad text;
  v_gen_cols text;
  v_missing int;
BEGIN
  SELECT string_agg(table_name || '.' || column_name, ', ') INTO v_bad
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND (table_name, column_name) IN (
           ('invoice_line_items','unit_price'), ('invoice_line_items','total_price'),
           ('invoice_line_items','tax_amount'), ('discount_approvals','original_amount'),
           ('discount_approvals','requested_discount'))
     AND NOT (numeric_precision = 15 AND numeric_scale = 2);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '1527 post-check: not numeric(15,2): %', v_bad;
  END IF;

  SELECT string_agg(a.attname, ',' ORDER BY a.attname) INTO v_gen_cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.invoice_line_items'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = 's';
  IF v_gen_cols IS DISTINCT FROM 'tax_amount,total_price' THEN
    RAISE EXCEPTION '1527 post-check: generated columns are now: %', COALESCE(v_gen_cols, '(none)');
  END IF;

  SELECT count(*) INTO v_missing
    FROM _m1527_con s
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = 'public.invoice_line_items'::regclass AND c.conname = s.conname);
  IF v_missing > 0 THEN
    RAISE EXCEPTION '1527 post-check: % constraint(s) were not re-created', v_missing;
  END IF;
END
$post$;
