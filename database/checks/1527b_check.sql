-- database/checks/1527b_check.sql
-- Proves migration 1527b. Run inside a transaction you roll back:
--   BEGIN;  \i database/checks/1527b_check.sql  ROLLBACK;
-- BEFORE 1527b: sections 0 and A work, section B fails with
--               "function calculate_item_tax(... boolean) does not exist"   (red)
-- AFTER  1527b: A, B and C all show 'ok'                                    (green)
-- Uses the first Uganda business and today's date. Writes nothing.

\pset pager off

\echo '--- 0. information: data this step depends on'
SELECT (SELECT count(*) FROM businesses WHERE country_code IS NULL) AS businesses_without_country,
       (SELECT count(*) FROM businesses b WHERE NOT EXISTS
          (SELECT 1 FROM wht_thresholds t WHERE t.business_id = b.id)) AS businesses_without_wht_threshold;

\echo '--- A. existing 8-argument behaviour (company goods still withheld, as today)'
WITH b AS (SELECT id FROM businesses WHERE country_code = 'UG' ORDER BY id LIMIT 1),
cases(label, cat, amt, ctype, expected) AS (VALUES
  ('goods, company 1,000,000 (old behaviour)', 'STANDARD_GOODS', 1000000, 'company',    'WHT_GOODS'),
  ('goods, individual (old behaviour)',        'STANDARD_GOODS', 1000000, 'individual', 'VAT_STD'))
SELECT c.label, r.tax_type_code AS got, r.tax_rate AS rate, c.expected,
       CASE WHEN r.tax_type_code = c.expected THEN 'ok' ELSE 'WRONG' END AS status
  FROM b CROSS JOIN cases c
  CROSS JOIN LATERAL calculate_item_tax(b.id, 'UG', c.cat, c.amt::numeric, 'sale', c.ctype, false, CURRENT_DATE) r;

\echo '--- B. new 9-argument call with p_exclude_withholding = true gives VAT, never withholding'
WITH b AS (SELECT id FROM businesses WHERE country_code = 'UG' ORDER BY id LIMIT 1),
cases(label, cat, amt, ctype) AS (VALUES
  ('goods, company, exclude WHT',                'STANDARD_GOODS', 1000000, 'company'),
  ('services, company 5,000,000, exclude WHT',   'SERVICES',       5000000, 'company'),
  ('goods, individual, exclude WHT',             'STANDARD_GOODS', 1000000, 'individual'))
SELECT c.label, r.tax_type_code AS got, r.tax_rate AS rate, r.is_withholding AS is_wht, r.tax_amount,
       CASE WHEN r.tax_type_code = 'VAT_STD' AND NOT COALESCE(r.is_withholding, false) THEN 'ok' ELSE 'WRONG' END AS status
  FROM b CROSS JOIN cases c
  CROSS JOIN LATERAL calculate_item_tax(b.id, 'UG', c.cat, c.amt::numeric, 'sale', c.ctype, false, CURRENT_DATE, true) r;

\echo '--- C. the 8-argument function is exactly the 9-argument one with false (nothing drifted)'
WITH b AS (SELECT id FROM businesses WHERE country_code = 'UG' ORDER BY id LIMIT 1),
cases(label, cat, amt, ctype) AS (VALUES
  ('goods, company',               'STANDARD_GOODS', 1000000, 'company'),
  ('services, company 5,000,000',  'SERVICES',       5000000, 'company'),
  ('services, company 500,000',    'SERVICES',        500000, 'company'),
  ('goods, individual',            'STANDARD_GOODS', 1000000, 'individual'))
SELECT c.label, o.tax_type_code AS eight_arg, n.tax_type_code AS nine_arg_false,
       CASE WHEN (o.tax_type_code, o.tax_rate, o.tax_amount, o.is_withholding, o.threshold_applied)
                 IS NOT DISTINCT FROM
                 (n.tax_type_code, n.tax_rate, n.tax_amount, n.is_withholding, n.threshold_applied)
            THEN 'ok' ELSE 'WRONG' END AS status
  FROM b CROSS JOIN cases c
  CROSS JOIN LATERAL calculate_item_tax(b.id, 'UG', c.cat, c.amt::numeric, 'sale', c.ctype, false, CURRENT_DATE) o
  CROSS JOIN LATERAL calculate_item_tax(b.id, 'UG', c.cat, c.amt::numeric, 'sale', c.ctype, false, CURRENT_DATE, false) n;
