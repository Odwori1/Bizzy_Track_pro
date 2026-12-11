-- 1527b_calculate_item_tax_exclude_withholding.sql
-- v29.0 findings F-53 (and decision D4, option A).
--
-- Problem: for company customers calculate_item_tax returns 6% withholding
-- (WHT_GOODS / WHT_SERVICES) instead of 18% VAT, and the invoice code then adds
-- that 6% to the bill and records no VAT.
--
-- Fix: a NEW 9-argument calculate_item_tax with p_exclude_withholding. When true
-- it skips the withholding branch and returns the normal VAT result. The
-- existing 8-argument function keeps its exact signature and defaults and
-- becomes a thin wrapper that calls the new one with false, so every existing
-- caller (POS, refunds, WHT certificates, tax endpoints) behaves EXACTLY as
-- before. The business logic lives in one place only.
--
-- Why not "add a defaulted 9th parameter" as the report suggested: that makes
-- 8-argument calls ambiguous, so the old function would have to be dropped,
-- which loses its grants and risks dependants. This approach needs no DROP.
--
-- ledger_account labels (2210/2220/2250) are deliberately NOT changed here:
-- their readers have not been traced yet. They are corrected with the tax
-- posting fixes (report migration 1531).
--
-- No BEGIN/COMMIT in this file; the caller supplies the transaction.

-- 1. The real implementation (9 arguments, no defaults)
CREATE OR REPLACE FUNCTION public.calculate_item_tax(
    p_business_id uuid,
    p_country_code character varying,
    p_product_category_code character varying,
    p_amount numeric,
    p_transaction_type character varying,
    p_customer_type character varying,
    p_is_export boolean,
    p_date date,
    p_exclude_withholding boolean)
 RETURNS TABLE(tax_type_id uuid, tax_type_code character varying, tax_type_name character varying, tax_rate numeric, taxable_amount numeric, tax_amount numeric, is_exempt boolean, is_zero_rated boolean, ledger_account character varying, applicable_rule_id uuid, is_withholding boolean, threshold_applied boolean)
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
    v_tax_type_id UUID;
    v_tax_type_code VARCHAR(20);
    v_tax_type_name VARCHAR(100);
    v_tax_rate NUMERIC(5,2);
    v_tax_rate_raw NUMERIC(5,2);          -- NEW: preserves NULL before COALESCE
    v_taxable_amount NUMERIC(15,2);
    v_tax_amount NUMERIC(15,2);
    v_is_exempt BOOLEAN;
    v_is_zero_rated BOOLEAN;
    v_ledger_account VARCHAR(10);
    v_applicable_rule_id UUID;
    v_is_withholding BOOLEAN := false;
    v_threshold_applied BOOLEAN := false;
    v_wht_threshold NUMERIC(15,2) DEFAULT 1000000.00;
    v_should_apply_wht BOOLEAN;
BEGIN
    v_taxable_amount := p_amount;
    v_tax_amount := 0;
    v_is_exempt := false;
    v_is_zero_rated := false;
    v_ledger_account := '2210';
    v_applicable_rule_id := NULL;

    SELECT COALESCE(threshold_amount, 1000000.00)
    INTO v_wht_threshold
    FROM wht_thresholds
    WHERE business_id = p_business_id
      AND effective_from <= p_date
      AND (effective_to IS NULL OR effective_to >= p_date)
    ORDER BY effective_from DESC
    LIMIT 1;

    IF p_exclude_withholding THEN
        -- VAT-only mode (decision D4-A). Sales invoices must not add withholding
        -- to the bill: the customer withholds it when paying. Skip the WHT branch
        -- entirely so the normal VAT lookup below runs.
        v_should_apply_wht := false;
        v_threshold_applied := false;
    ELSIF p_customer_type = 'company' THEN
        IF p_product_category_code = 'STANDARD_GOODS' THEN
            v_should_apply_wht := true;
            v_threshold_applied := false;
        ELSIF p_product_category_code = 'SERVICES' THEN
            v_should_apply_wht := (p_amount > v_wht_threshold);
            v_threshold_applied := v_should_apply_wht;
        ELSE
            v_should_apply_wht := false;
            v_threshold_applied := false;
        END IF;
    ELSE
        v_should_apply_wht := false;
        v_threshold_applied := false;
    END IF;

    IF v_should_apply_wht THEN
        SELECT tt.id, tt.tax_code, tt.tax_name, ctr.tax_rate,  -- NOTE: no COALESCE here
               true, v_threshold_applied
        INTO v_tax_type_id, v_tax_type_code, v_tax_type_name, v_tax_rate_raw,
             v_is_withholding, v_threshold_applied
        FROM country_product_tax_mappings cptm
        JOIN tax_types tt ON tt.id = cptm.tax_type_id
        LEFT JOIN country_tax_rates ctr ON ctr.tax_type_id = tt.id
            AND ctr.country_code = p_country_code
            AND ctr.effective_from <= p_date
            AND (ctr.effective_to IS NULL OR ctr.effective_to >= p_date)
            AND ctr.is_default = true
        WHERE cptm.country_code = p_country_code
            AND cptm.product_category_code = p_product_category_code
            AND cptm.is_active = true
            AND tt.tax_code LIKE 'WHT_%'
            AND (
                cptm.conditions->>'customer_types' IS NULL
                OR cptm.conditions->>'customer_types' LIKE '%' || p_customer_type || '%'
            )
        ORDER BY cptm.priority
        LIMIT 1;
    ELSE
        SELECT tt.id, tt.tax_code, tt.tax_name, ctr.tax_rate,  -- NOTE: no COALESCE here
               false, false
        INTO v_tax_type_id, v_tax_type_code, v_tax_type_name, v_tax_rate_raw,
             v_is_withholding, v_threshold_applied
        FROM country_product_tax_mappings cptm
        JOIN tax_types tt ON tt.id = cptm.tax_type_id
        LEFT JOIN country_tax_rates ctr ON ctr.tax_type_id = tt.id
            AND ctr.country_code = p_country_code
            AND ctr.effective_from <= p_date
            AND (ctr.effective_to IS NULL OR ctr.effective_to >= p_date)
            AND ctr.is_default = true
        WHERE cptm.country_code = p_country_code
            AND cptm.product_category_code = p_product_category_code
            AND cptm.is_active = true
            AND NOT tt.tax_code LIKE 'WHT_%'
            AND (
                cptm.conditions->>'customer_types' IS NULL
                OR cptm.conditions->>'customer_types' LIKE '%' || p_customer_type || '%'
            )
        ORDER BY cptm.priority
        LIMIT 1;
    END IF;

    IF v_tax_type_id IS NULL THEN
        SELECT tt.id, tt.tax_code, tt.tax_name, ctr.tax_rate  -- NOTE: no COALESCE here
        INTO v_tax_type_id, v_tax_type_code, v_tax_type_name, v_tax_rate_raw
        FROM tax_types tt
        LEFT JOIN country_tax_rates ctr ON ctr.tax_type_id = tt.id
            AND ctr.country_code = p_country_code
            AND ctr.effective_from <= p_date
            AND (ctr.effective_to IS NULL OR ctr.effective_to >= p_date)
            AND ctr.is_default = true
        WHERE tt.tax_code = 'VAT_STD'
        LIMIT 1;
    END IF;

    v_is_exempt := (v_tax_type_code IN ('EXEMPT'));
    v_is_zero_rated := (v_tax_type_code IN ('ZERO_RATED'));

    -- ============================================================
    -- NEW: Fail loudly on genuine data gaps. A NULL raw rate is only
    -- acceptable for tax types that are legitimately exempt/zero-rated
    -- (which have no meaningful "rate" to store). For any other tax
    -- type, a NULL here means country_tax_rates has a coverage gap for
    -- this date — exactly the migration-704 failure mode. Stop instead
    -- of silently charging 0%.
    -- ============================================================
    IF v_tax_rate_raw IS NULL AND NOT v_is_exempt AND NOT v_is_zero_rated THEN
        RAISE EXCEPTION 'TAX_RATE_GAP: No active country_tax_rates row for tax_type_code=%, country=%, date=%. Check for an is_default flag left unset or an expired effective_to with no successor row.',
            v_tax_type_code, p_country_code, p_date
            USING ERRCODE = 'P0001';
    END IF;

    v_tax_rate := COALESCE(v_tax_rate_raw, 0.00);

    IF NOT v_is_exempt AND NOT v_is_zero_rated THEN
        v_tax_amount := ROUND(p_amount * v_tax_rate / 100, 2);
    END IF;

    IF p_transaction_type = 'purchase' THEN
        v_ledger_account := '2220';
    ELSIF v_is_withholding THEN
        v_ledger_account := '2250';
    END IF;

    tax_type_id := v_tax_type_id;
    tax_type_code := v_tax_type_code;
    tax_type_name := v_tax_type_name;
    tax_rate := v_tax_rate;
    taxable_amount := v_taxable_amount;
    tax_amount := v_tax_amount;
    is_exempt := v_is_exempt;
    is_zero_rated := v_is_zero_rated;
    ledger_account := v_ledger_account;
    applicable_rule_id := v_applicable_rule_id;
    is_withholding := v_is_withholding;
    threshold_applied := v_threshold_applied;

    RETURN NEXT;
END;
$function$;

-- 2. The existing 8-argument function: same signature, same defaults, same
--    return type; now delegates with p_exclude_withholding = false.
CREATE OR REPLACE FUNCTION public.calculate_item_tax(p_business_id uuid, p_country_code character varying, p_product_category_code character varying, p_amount numeric, p_transaction_type character varying DEFAULT 'sale'::character varying, p_customer_type character varying DEFAULT 'company'::character varying, p_is_export boolean DEFAULT false, p_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(tax_type_id uuid, tax_type_code character varying, tax_type_name character varying, tax_rate numeric, taxable_amount numeric, tax_amount numeric, is_exempt boolean, is_zero_rated boolean, ledger_account character varying, applicable_rule_id uuid, is_withholding boolean, threshold_applied boolean)
 LANGUAGE sql
 STABLE
AS $wrapper$
    SELECT * FROM public.calculate_item_tax(
        p_business_id, p_country_code, p_product_category_code, p_amount,
        p_transaction_type, p_customer_type, p_is_export, p_date, false);
$wrapper$;

-- 3. Post-condition: exactly one 8-arg and one 9-arg overload must exist.
DO $post$
DECLARE n int;
BEGIN
    SELECT count(*) INTO n FROM pg_proc
     WHERE proname = 'calculate_item_tax' AND pronamespace = 'public'::regnamespace;
    IF n <> 2 THEN
        RAISE EXCEPTION '1527b post-check: expected 2 calculate_item_tax overloads, found %', n;
    END IF;
END
$post$;
