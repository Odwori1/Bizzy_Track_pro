-- 1528: enforce_invoice_state
-- Once an invoice has been issued (issued_at set) its facts are frozen and its money state must be
-- consistent with its recorded payments. Drafts and legacy rows (issued_at NULL) are not governed.
-- Errors start with INVOICE_STATE_VIOLATION: so the application can map them.

CREATE OR REPLACE FUNCTION public.enforce_invoice_state()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  v_recorded numeric(15,2);
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.issued_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: issued invoice % cannot be deleted; cancel it instead', OLD.invoice_number;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.issued_at IS NOT NULL THEN
      IF NEW.issued_at IS DISTINCT FROM OLD.issued_at
         OR NEW.issue_journal_entry_id IS DISTINCT FROM OLD.issue_journal_entry_id
         OR NEW.business_id IS DISTINCT FROM OLD.business_id
         OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
         OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
         OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
         OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
         OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
         OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
         OR NEW.total_discount IS DISTINCT FROM OLD.total_discount
         OR NEW.total_amount IS DISTINCT FROM OLD.total_amount THEN
        RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: the issued facts of invoice % (number, date, customer, amounts, issue entry) cannot be changed', OLD.invoice_number;
      END IF;
      IF OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM 'cancelled' THEN
        RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % is cancelled and cannot change status', OLD.invoice_number;
      END IF;
    END IF;
  END IF;

  IF NEW.issued_at IS NULL THEN
    RETURN NEW;  -- never issued: not governed
  END IF;

  IF NEW.status NOT IN ('sent', 'partially_paid', 'paid', 'cancelled') THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: issued invoice % cannot have status "%" (allowed: sent, partially_paid, paid, cancelled)', NEW.invoice_number, NEW.status;
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_recorded
    FROM invoice_payments
   WHERE invoice_id = NEW.id AND status = 'recorded';

  IF NEW.amount_paid IS DISTINCT FROM v_recorded THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % amount_paid % does not equal its recorded payments %', NEW.invoice_number, NEW.amount_paid, v_recorded;
  END IF;
  IF NEW.amount_paid < 0 OR NEW.amount_paid > NEW.total_amount THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % amount_paid % is outside 0 to the total %', NEW.invoice_number, NEW.amount_paid, NEW.total_amount;
  END IF;

  IF NEW.status = 'paid' AND NEW.amount_paid <> NEW.total_amount THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % cannot be paid: balance is not zero', NEW.invoice_number;
  END IF;
  IF NEW.status = 'partially_paid' AND NOT (NEW.amount_paid > 0 AND NEW.amount_paid < NEW.total_amount) THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % is partially_paid but amount_paid % is not between 0 and the total', NEW.invoice_number, NEW.amount_paid;
  END IF;
  IF NEW.status = 'sent' AND NEW.amount_paid <> 0 THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % is sent but has payments recorded', NEW.invoice_number;
  END IF;
  IF NEW.status = 'cancelled' THEN
    IF NEW.amount_paid <> 0 OR NEW.cancelled_at IS NULL THEN
      RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % can only be cancelled with no payments and a cancelled_at', NEW.invoice_number;
    END IF;
  ELSIF NEW.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'INVOICE_STATE_VIOLATION: invoice % has cancelled_at set but is not cancelled', NEW.invoice_number;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER enforce_invoice_state
  BEFORE INSERT OR UPDATE OR DELETE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.enforce_invoice_state();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.invoices'::regclass AND tgname = 'enforce_invoice_state'
       AND tgenabled = 'O' AND tgtype = 31
  ) THEN
    RAISE EXCEPTION '1528 post-condition failed: enforce_invoice_state is missing or does not cover insert, update and delete';
  END IF;
END $$;
