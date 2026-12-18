-- 1527c: mark which tax categories are service categories.
-- Drives the invoice issue entry (service lines -> 4200, goods lines -> 4100).
ALTER TABLE product_tax_categories
  ADD COLUMN is_service boolean NOT NULL DEFAULT false;

UPDATE product_tax_categories
   SET is_service = true
 WHERE category_code IN ('SERVICES','DIGITAL_SERVICES','EDUCATION_SERVICES','FINANCIAL_SERVICES');

DO $$
DECLARE v_flagged text;
BEGIN
  SELECT string_agg(category_code, ',' ORDER BY category_code) INTO v_flagged
    FROM product_tax_categories WHERE is_service;
  IF v_flagged IS DISTINCT FROM 'DIGITAL_SERVICES,EDUCATION_SERVICES,FINANCIAL_SERVICES,SERVICES' THEN
    RAISE EXCEPTION '1527c post-condition failed: flagged categories are %', COALESCE(v_flagged, 'none');
  END IF;
END $$;
