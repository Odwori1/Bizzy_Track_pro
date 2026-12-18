CREATE OR REPLACE FUNCTION public.sync_wallet_balance_from_journal()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_wallet_id UUID;
    v_wallet_balance_change DECIMAL(15,2);
    v_gl_account_id UUID;
    v_business_id UUID;
    v_account_type VARCHAR(50);
    v_old_balance DECIMAL(15,2);
    v_new_balance DECIMAL(15,2);
    v_description TEXT;
    v_transaction_type VARCHAR(50);
    v_reference_type VARCHAR(50);
    v_reference_id TEXT;
    v_reference_uuid UUID;
    v_matching_wallet_count INT;
BEGIN
    SELECT ca.id, ca.business_id, ca.account_type
    INTO v_gl_account_id, v_business_id, v_account_type
    FROM chart_of_accounts ca
    WHERE ca.id = NEW.account_id;

    IF v_gl_account_id IS NOT NULL AND v_account_type = 'asset' THEN

        -- ====================================================================
        -- MIGRATION 1523 (Phase 2, Part 2.4 hardening):
        -- Prefer the wallet explicitly declared on the line
        -- (journal_entry_lines.wallet_id, added by Migration 1522) over the
        -- old ambiguous LIMIT-1-no-ORDER-BY lookup. Root cause: a confirmed
        -- live $10,000 vendor payment silently moved a different wallet's
        -- balance than the one declared, because multiple active wallets
        -- shared one gl_account_id and this function picked arbitrarily.
        -- 47 (business_id, gl_account_id) pairs were confirmed to have this
        -- shape platform-wide as of the audit that found this.
        -- ====================================================================
        IF NEW.wallet_id IS NOT NULL THEN
            -- Trust but verify: the declared wallet_id must actually be a
            -- real, active wallet on THIS account for THIS business. A
            -- caller passing a stale or wrong wallet_id must fail loudly,
            -- not silently move an unrelated wallet's balance.
            SELECT w.id, w.current_balance
            INTO v_wallet_id, v_old_balance
            FROM money_wallets w
            WHERE w.id = NEW.wallet_id
              AND w.business_id = v_business_id
              AND w.gl_account_id = v_gl_account_id
              AND w.is_active = true;

            IF v_wallet_id IS NULL THEN
                RAISE EXCEPTION
                    'WALLET_MISMATCH: journal_entry_lines.wallet_id % is not an active wallet on account % for business % (journal_entry_line_id %)',
                    NEW.wallet_id, v_gl_account_id, v_business_id, NEW.id;
            END IF;
        ELSE
            -- No wallet declared on this line. Safe only when exactly one
            -- active wallet exists on this account — there's no ambiguity
            -- to guess at, so the legacy behavior is correct here and stays
            -- unchanged. When more than one wallet shares this account and
            -- nothing tells us which one, fail loudly (Goal 1) instead of
            -- silently repeating the corruption this migration exists to fix.
            SELECT COUNT(*) INTO v_matching_wallet_count
            FROM money_wallets w
            WHERE w.business_id = v_business_id
              AND w.gl_account_id = v_gl_account_id
              AND w.is_active = true;

            IF v_matching_wallet_count > 1 THEN
                RAISE EXCEPTION
                    'AMBIGUOUS_WALLET: % active wallets share account % for business % and journal_entry_lines.wallet_id was not set (journal_entry_line_id %)',
                    v_matching_wallet_count, v_gl_account_id, v_business_id, NEW.id;
            END IF;

            SELECT w.id, w.current_balance
            INTO v_wallet_id, v_old_balance
            FROM money_wallets w
            WHERE w.business_id = v_business_id
              AND w.gl_account_id = v_gl_account_id
              AND w.is_active = true
            LIMIT 1;
        END IF;
        -- ==================== END MIGRATION 1523 CHANGE ====================

        IF v_wallet_id IS NOT NULL THEN
            v_wallet_balance_change := CASE
                WHEN NEW.line_type = 'debit' THEN NEW.amount
                WHEN NEW.line_type = 'credit' THEN -NEW.amount
                ELSE 0
            END;

            UPDATE money_wallets
            SET current_balance = current_balance + v_wallet_balance_change,
                updated_at = NOW()
            WHERE id = v_wallet_id
            RETURNING current_balance INTO v_new_balance;

            SELECT
                COALESCE(je.description, 'Journal entry: ' || je.reference_type || ' ' || je.reference_id),
                je.reference_type,
                je.reference_id
            INTO v_description, v_reference_type, v_reference_id
            FROM journal_entries je
            WHERE je.id = NEW.journal_entry_id;

            v_transaction_type := CASE
                WHEN v_reference_type = 'wallet_transfer' THEN 'transfer'
                WHEN v_reference_type = 'OPENING_BALANCE' THEN 'opening_balance'
                WHEN NEW.line_type = 'debit' THEN 'income'
                WHEN NEW.line_type = 'credit' THEN 'expense'
                ELSE 'transfer'
            END;

            IF v_reference_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                v_reference_uuid := v_reference_id::UUID;
            ELSE
                v_reference_uuid := NULL;
            END IF;

            INSERT INTO wallet_transactions (
                business_id, wallet_id, journal_entry_line_id, transaction_type,
                amount, balance_before, balance_after, description,
                reference_type, reference_id, created_at
            ) VALUES (
                v_business_id, v_wallet_id, NEW.id, v_transaction_type,
                ABS(NEW.amount), v_old_balance, v_new_balance, v_description,
                v_reference_type, v_reference_uuid, NOW()
            );

            RAISE NOTICE 'Wallet % % as %: % → % (Δ %), Reference: %/%',
                v_wallet_id,
                CASE WHEN NEW.line_type = 'debit' THEN 'increased' ELSE 'decreased' END,
                v_transaction_type, v_old_balance, v_new_balance,
                v_wallet_balance_change, v_reference_type, v_reference_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;
