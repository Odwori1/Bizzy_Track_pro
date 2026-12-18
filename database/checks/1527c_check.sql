-- 1527c_check.sql (read-only)
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM information_schema.columns
   WHERE table_name = 'product_tax_categories' AND column_name = 'is_service'
     AND data_type = 'boolean' AND is_nullable = 'NO')
  THEN 'ok' ELSE 'WRONG: is_service column missing or wrong type' END AS a_column;

SELECT CASE WHEN (SELECT string_agg(category_code, ',' ORDER BY category_code)
                    FROM product_tax_categories WHERE is_service)
              = 'DIGITAL_SERVICES,EDUCATION_SERVICES,FINANCIAL_SERVICES,SERVICES'
  THEN 'ok' ELSE 'WRONG: wrong set of service categories' END AS b_flagged_set;

SELECT CASE WHEN has_column_privilege('bizzytrack_user', 'product_tax_categories', 'is_service', 'SELECT')
  THEN 'ok' ELSE 'WRONG: app user cannot read is_service' END AS c_privilege;
