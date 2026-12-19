/*<<<REGION1>>>*/
import { AccountingService } from './accountingService.js';
import { DiscountAccountingService } from './discountAccountingService.js';
/*<<<REGION2>>>*/
// ================ STEP 5a: INVOICE ISSUE (accrual posting) HELPERS ================
// The system account roles an invoice posts to. ONE place only; this moves into the shared
// system-account map with migration 1530 (readiness function). Do not copy these codes elsewhere.
const INVOICE_ACCOUNTS = {
  receivable: '1200',
  goodsRevenue: '4100',
  serviceRevenue: '4200',
  salesTaxPayable: '2120'
};

// Money is handled as integer cents (BigInt), never as floating-point sums.
const centsFromDecimal = (value, label) => {
  const text = String(value ?? '0').trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new InvoiceError('INVALID_AMOUNT', `${label}: "${text}" is not a non-negative decimal amount`, 422);
  }
  const fraction = match[2] ?? '';
  let cents = BigInt(match[1]) * 100n + BigInt((fraction + '00').slice(0, 2));
  if (fraction.length > 2 && fraction.charCodeAt(2) >= 53) cents += 1n; // third digit >= '5'
  return cents;
};
const centsToString = (cents) => `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/*<<<REGION3>>>*/
  // STEP5A-APPLIED
  /**
   * Issue an invoice: post the accrual entry and mark the invoice issued (Step 5a).
   *
   *   Dr 1200 Receivable          total_amount
   *   Dr 4110-4113 Discounts      the discount, by discount type (from discount_breakdown)
   *   Cr 4100 Sales Revenue       product lines, gross
   *   Cr 4200 Service Revenue     service lines, gross
   *   Cr 2120 Sales Tax Payable   tax_amount
   *
   * This balances because total_amount = subtotal + tax_amount - discount_amount, which the
   * method verifies against the stored lines (to the cent) before posting anything.
   *
   *  - journal_date is left to createJournalEntry: today in the business timezone (D8);
   *    a closed period gives PERIOD_LOCKED.
   *  - a zero-total invoice (nothing to post) is marked issued with no entry.
   *  - a discount waiting for approval, or approved but not yet applied, blocks the issue.
   *  - legacy rows: an unissued 'sent' invoice may be issued if its header equals its lines
   *    and nothing was paid; stored paid / partially_paid invoices and any invoice with money
   *    already recorded by the old payment code are refused.
   *  - promo usage is counted here, once (D6).
   *  - optional 4th argument sharedClient: run inside the caller's transaction (all-or-nothing
   *    through a savepoint called issue_invoice).
   */
  async issueInvoice(invoiceId, userId, businessId, sharedClient = null) {
    const ownsTransaction = !sharedClient;
    const client = ownsTransaction ? await getClient() : sharedClient;
    let finished = false;

    try {
      if (ownsTransaction) await client.query('BEGIN');
      else await client.query('SAVEPOINT issue_invoice');

      // ---- lock and load the invoice
      const found = await client.query(
        `SELECT * FROM invoices WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [invoiceId, businessId]
      );
      if (found.rows.length === 0) {
        throw new InvoiceError('INVOICE_NOT_FOUND', `Invoice not found: ${invoiceId}`, 404);
      }
      const invoice = found.rows[0];

      // ---- state rules
      if (invoice.issued_at) {
        throw new InvoiceError('INVOICE_ALREADY_ISSUED', `Invoice ${invoice.invoice_number} was already issued`, 409);
      }
      if (invoice.status === 'cancelled' || invoice.cancelled_at) {
        throw new InvoiceError('INVOICE_CANCELLED', `Invoice ${invoice.invoice_number} is cancelled and cannot be issued`, 409);
      }
      if (invoice.status !== 'draft' && invoice.status !== 'sent') {
        throw new InvoiceError(
          'INVALID_INVOICE_STATE',
          `Invoice ${invoice.invoice_number} has status "${invoice.status}" and was never issued; legacy paid or partly paid invoices cannot be issued`,
          409
        );
      }
      if (centsFromDecimal(invoice.amount_paid, 'amount_paid') > 0n) {
        throw new InvoiceError(
          'INVOICE_HAS_LEGACY_PAYMENT',
          `Invoice ${invoice.invoice_number} already has money recorded by the old payment code; issuing it would double-book revenue`,
          409
        );
      }

      // ---- discount approval rules
      if (invoice.requires_approval) {
        const approval = invoice.approval_id
          ? (await client.query(
              `SELECT status FROM discount_approvals WHERE id = $1 AND business_id = $2`,
              [invoice.approval_id, businessId]
            )).rows[0]
          : null;
        if (!approval) {
          throw new InvoiceError('DISCOUNT_APPROVAL_MISSING', `Invoice ${invoice.invoice_number} needs a discount approval that cannot be found`, 409);
        }
        if (approval.status === 'pending') {
          throw new InvoiceError('DISCOUNT_APPROVAL_PENDING', `Invoice ${invoice.invoice_number} has a discount waiting for approval`, 409);
        }
        if (approval.status === 'approved' && centsFromDecimal(invoice.discount_amount, 'discount_amount') === 0n) {
          throw new InvoiceError(
            'DISCOUNT_APPROVAL_NOT_APPLIED',
            `The discount on invoice ${invoice.invoice_number} was approved but has not been applied to the invoice`,
            409
          );
        }
        // rejected / cancelled: the invoice stays at full price and may be issued
      }

      // ---- amounts, from the STORED lines (exact cents)
      const lineResult = await client.query(
        `SELECT l.id, l.service_id, l.product_id,
                l.total_price::text AS total_price, l.tax_amount::text AS tax_amount,
                COALESCE(c.is_service, false) AS category_is_service
           FROM invoice_line_items l
           LEFT JOIN product_tax_categories c ON c.category_code = l.tax_category_code
          WHERE l.invoice_id = $1`,
        [invoice.id]
      );

      let goods = 0n;
      let services = 0n;
      let tax = 0n;
      for (const line of lineResult.rows) {
        const price = centsFromDecimal(line.total_price, 'line total_price');
        tax += centsFromDecimal(line.tax_amount, 'line tax_amount');
        const isService = line.service_id ? true : (line.product_id ? false : line.category_is_service);
        if (isService) services += price;
        else goods += price;
      }
      const subtotal = goods + services;
      const discount = centsFromDecimal(invoice.discount_amount, 'discount_amount');
      const total = centsFromDecimal(invoice.total_amount, 'total_amount');

      if (
        centsFromDecimal(invoice.subtotal, 'subtotal') !== subtotal ||
        centsFromDecimal(invoice.tax_amount, 'tax_amount') !== tax ||
        discount > subtotal + tax ||
        total !== subtotal + tax - discount
      ) {
        throw new InvoiceError(
          'INVOICE_TOTALS_MISMATCH',
          `Invoice ${invoice.invoice_number}: header (subtotal ${invoice.subtotal}, tax ${invoice.tax_amount}, discount ${invoice.discount_amount}, total ${invoice.total_amount}) ` +
          `does not equal its lines (subtotal ${centsToString(subtotal)}, tax ${centsToString(tax)})`,
          422
        );
      }

      // ---- the discount, split by type (reconciled to the header to the cent)
      const discountByAccount = new Map();
      const promoIds = [];
      if (discount > 0n) {
        let raw = invoice.discount_breakdown;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch { raw = null; }
        }
        const items = [];
        for (const part of (Array.isArray(raw) ? raw : [])) {
          const cents = centsFromDecimal(Number(part.amount).toFixed(6), 'discount breakdown amount');
          if (cents > 0n) {
            items.push({
              code: DiscountAccountingService.getDiscountAccountByType(part.type),
              cents,
              type: part.type,
              id: part.id
            });
          }
        }
        if (items.length === 0) {
          // discount recorded without a breakdown: general sales discount
          items.push({ code: DiscountAccountingService.getDiscountAccountByType('GENERAL'), cents: discount, type: 'GENERAL', id: null });
        } else {
          const sum = items.reduce((s, i) => s + i.cents, 0n);
          const diff = discount - sum;
          const gap = diff < 0n ? -diff : diff;
          if (gap > BigInt(items.length)) {
            throw new InvoiceError(
              'INVOICE_DISCOUNT_MISMATCH',
              `Invoice ${invoice.invoice_number}: discount breakdown adds up to ${centsToString(sum)} but the invoice discount is ${centsToString(discount)}`,
              422
            );
          }
          if (diff !== 0n) {
            let largest = items[0];
            for (const i of items) if (i.cents > largest.cents) largest = i;
            largest.cents += diff; // rounding difference of at most one cent per discount
          }
        }
        for (const i of items) {
          discountByAccount.set(i.code, (discountByAccount.get(i.code) ?? 0n) + i.cents);
          if (i.type === 'PROMOTIONAL' && typeof i.id === 'string' && UUID_PATTERN.test(i.id)) promoIds.push(i.id);
        }
      }

      // ---- the entry
      const entryLines = [];
      const add = (code, type, cents, description) => {
        if (cents > 0n) entryLines.push({ account_code: code, line_type: type, amount: centsToString(cents), description });
      };
      add(INVOICE_ACCOUNTS.receivable, 'debit', total, `Receivable for invoice ${invoice.invoice_number}`);
      for (const [code, cents] of discountByAccount) {
        add(code, 'debit', cents, `Discount on invoice ${invoice.invoice_number}`);
      }
      add(INVOICE_ACCOUNTS.goodsRevenue, 'credit', goods, `Sales on invoice ${invoice.invoice_number}`);
      add(INVOICE_ACCOUNTS.serviceRevenue, 'credit', services, `Services on invoice ${invoice.invoice_number}`);
      add(INVOICE_ACCOUNTS.salesTaxPayable, 'credit', tax, `Sales tax on invoice ${invoice.invoice_number}`);

      let entry = null;
      if (entryLines.length > 0) {
        entry = await AccountingService.createJournalEntry(
          {
            business_id: businessId,
            description: `Invoice ${invoice.invoice_number} issued`,
            reference_type: 'invoice_issue',
            reference_id: invoice.id,
            lines: entryLines
          },
          userId,
          client
        );
      }

      await client.query(
        `UPDATE invoices
            SET issued_at = NOW(),
                issue_journal_entry_id = $2,
                status = 'sent',
                updated_at = NOW()
          WHERE id = $1`,
        [invoice.id, entry ? entry.journal_entry.id : null]
      );

      if (entry) {
        await client.query(
          `UPDATE discount_allocations
              SET journal_entry_id = $1, status = 'APPLIED', applied_at = COALESCE(applied_at, NOW())
            WHERE invoice_id = $2 AND business_id = $3 AND status <> 'VOID'`,
          [entry.journal_entry.id, invoice.id, businessId]
        );
      }
      for (const promoId of promoIds) {
        await client.query(
          `UPDATE promotional_discounts SET times_used = COALESCE(times_used, 0) + 1 WHERE id = $1 AND business_id = $2`,
          [promoId, businessId]
        );
      }

      if (ownsTransaction) await client.query('COMMIT');
      else await client.query('RELEASE SAVEPOINT issue_invoice');
      finished = true;

      const issued = await this.getInvoiceById(invoice.id, businessId, client);

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'invoice.issued',
        resourceType: 'invoice',
        resourceId: invoice.id,
        newValues: {
          invoice_number: invoice.invoice_number,
          total_amount: invoice.total_amount,
          journal_entry_id: entry ? entry.journal_entry.id : null
        }
      });

      log.info('Invoice issued', {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoice_number,
        businessId,
        userId,
        journalEntryId: entry ? entry.journal_entry.id : null
      });

      return {
        ...issued,
        issue_entry: entry
          ? { id: entry.journal_entry.id, reference_number: entry.journal_entry.reference_number }
          : null
      };

    } catch (error) {
      if (!finished) {
        try {
          await client.query(ownsTransaction ? 'ROLLBACK' : 'ROLLBACK TO SAVEPOINT issue_invoice');
        } catch (rollbackError) {
          log.error('Invoice issue: rollback failed', rollbackError);
        }
      }
      log.error('Invoice issue failed', error);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  },
/*<<<END>>>*/
