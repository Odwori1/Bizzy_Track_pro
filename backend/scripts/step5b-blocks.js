/*<<<WALLET_CONST>>>*/
// Payment method -> the ledger accounts a wallet must sit on to take that payment (D9, strict).
// 'other' is deliberately absent: it has no automatic account and always needs an explicit wallet.
export const PAYMENT_METHOD_ACCOUNTS = {
  cash:          ['1110'],
  bank_transfer: ['1120'],
  cheque:        ['1120'],
  mobile_money:  ['1130'],
  credit_card:   ['1120', '1130']
};

/**
 * Named, HTTP-mappable wallet error (code + status), like InvoiceError and AccountingError.
 */
export class WalletError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
    this.status = status;
  }
}
/*<<<WALLET_METHOD>>>*/
  // STEP5B-APPLIED (walletService)
  /**
   * Decide which wallet takes (or pays) money for a payment method (Step 5b, D9).
   * Runs on the caller's client; never opens a connection of its own.
   *
   *  - an explicit walletId must belong to the business, be active, sit on a ledger account, and
   *    that account must be one the method allows (any of the three cash-type accounts for 'other')
   *  - no walletId: exactly one active wallet on the allowed account(s) is used; none gives
   *    NO_WALLET_FOR_METHOD; several give AMBIGUOUS_WALLET (the caller must choose)
   *  - 'other' always needs an explicit wallet
   * Returns { wallet_id, wallet_name, account_code }.
   */
  static async resolvePaymentWallet(client, businessId, paymentMethod, walletId = null) {
    const methodAccounts = PAYMENT_METHOD_ACCOUNTS[paymentMethod];
    if (!methodAccounts && paymentMethod !== 'other') {
      throw new WalletError('UNSUPPORTED_PAYMENT_METHOD', `Unsupported payment method: ${paymentMethod}`, 422);
    }
    const allowed = methodAccounts || [...new Set(Object.values(WALLET_TYPE_ACCOUNT_MAP))];

    if (walletId) {
      const found = await client.query(
        `SELECT w.id, w.name, w.is_active, ca.account_code
           FROM money_wallets w
           LEFT JOIN chart_of_accounts ca ON ca.id = w.gl_account_id AND ca.business_id = w.business_id
          WHERE w.id = $1 AND w.business_id = $2`,
        [walletId, businessId]
      );
      const wallet = found.rows[0];
      if (!wallet) throw new WalletError('WALLET_NOT_FOUND', `Wallet not found for this business: ${walletId}`, 404);
      if (!wallet.is_active) throw new WalletError('WALLET_INACTIVE', `Wallet "${wallet.name}" is not active`, 422);
      if (!wallet.account_code) {
        throw new WalletError('WALLET_NOT_LINKED', `Wallet "${wallet.name}" is not linked to a chart-of-accounts entry`, 422);
      }
      if (!allowed.includes(wallet.account_code)) {
        throw new WalletError(
          'WALLET_METHOD_MISMATCH',
          `Wallet "${wallet.name}" (account ${wallet.account_code}) cannot take a ${paymentMethod} payment; allowed accounts: ${allowed.join(', ')}`,
          422
        );
      }
      return { wallet_id: wallet.id, wallet_name: wallet.name, account_code: wallet.account_code };
    }

    if (!methodAccounts) {
      throw new WalletError('WALLET_REQUIRED', `A payment method of "${paymentMethod}" needs an explicit wallet_id`, 422);
    }

    const candidates = await client.query(
      `SELECT w.id, w.name, ca.account_code
         FROM money_wallets w
         JOIN chart_of_accounts ca ON ca.id = w.gl_account_id AND ca.business_id = w.business_id
        WHERE w.business_id = $1 AND w.is_active AND ca.account_code = ANY($2::text[])
        ORDER BY ca.account_code, w.name`,
      [businessId, allowed]
    );
    if (candidates.rows.length === 0) {
      throw new WalletError('NO_WALLET_FOR_METHOD', `No active wallet can take a ${paymentMethod} payment (accounts ${allowed.join(', ')})`, 422);
    }
    if (candidates.rows.length > 1) {
      throw new WalletError(
        'AMBIGUOUS_WALLET',
        `More than one active wallet can take a ${paymentMethod} payment (${candidates.rows.map((r) => r.name).join(', ')}); choose one with wallet_id`,
        422
      );
    }
    const only = candidates.rows[0];
    return { wallet_id: only.id, wallet_name: only.name, account_code: only.account_code };
  }

/*<<<INVOICE_IMPORT>>>*/
import { WalletService } from './walletService.js';
/*<<<INVOICE_PAYMENT>>>*/
  // STEP5B-APPLIED
  /**
   * Record a payment against an invoice (Step 5b).
   *
   *   Dr <wallet's own ledger account>   amount   (with wallet_id)
   *   Cr 1200 Accounts Receivable        amount
   *   reference_type invoice_payment, reference_id the payment's id
   *
   *  - one invoice_payments row per payment; amount_paid is the SUM of recorded payments
   *  - status is derived: partially_paid, then paid when the balance reaches zero
   *  - a draft invoice is issued first (the accrual entry), in the same transaction
   *  - idempotency_key: a retry with the same key and amount returns the original result and
   *    records nothing new; the same key with a different invoice or amount is refused
   *  - refused: overpayment, no balance, a cancelled invoice, a future payment date, a payment
   *    dated before the invoice, a wallet that does not fit the method, an ambiguous wallet
   *  - optional 5th argument sharedClient: run inside the caller's transaction (all-or-nothing
   *    through a savepoint called record_payment)
   */
  async recordPayment(invoiceId, paymentData, userId, businessId, sharedClient = null) {
    const ownsTransaction = !sharedClient;
    const client = ownsTransaction ? await getClient() : sharedClient;
    let finished = false;

    try {
      if (ownsTransaction) await client.query('BEGIN');
      else await client.query('SAVEPOINT record_payment');

      // ---- input rules that need no database
      const method = paymentData?.payment_method;
      const amount = centsFromDecimal(String(paymentData?.amount ?? ''), 'payment amount');
      if (amount <= 0n) {
        throw new InvoiceError('INVALID_PAYMENT', 'Payment amount must be greater than 0', 400);
      }

      // ---- lock the invoice
      const found = await client.query(
        `SELECT * FROM invoices WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [invoiceId, businessId]
      );
      if (found.rows.length === 0) {
        throw new InvoiceError('INVOICE_NOT_FOUND', `Invoice not found: ${invoiceId}`, 404);
      }
      let invoice = found.rows[0];

      // ---- idempotent retry (checked first: a retry of a payment that settled the invoice must not be refused)
      const idempotencyKey = paymentData.idempotency_key || null;
      if (idempotencyKey) {
        const existing = (await client.query(
          `SELECT id, invoice_id, amount::text AS amount, payment_method, wallet_id, journal_entry_id, payment_date
             FROM invoice_payments WHERE business_id = $1 AND idempotency_key = $2`,
          [businessId, idempotencyKey]
        )).rows[0];
        if (existing) {
          if (existing.invoice_id !== invoice.id || centsFromDecimal(existing.amount, 'payment amount') !== amount) {
            throw new InvoiceError(
              'IDEMPOTENCY_KEY_REUSED',
              'This idempotency_key was already used for a different payment',
              409
            );
          }
          if (ownsTransaction) await client.query('COMMIT');
          else await client.query('RELEASE SAVEPOINT record_payment');
          finished = true;
          const current = await this.getInvoiceById(invoice.id, businessId, client);
          return { ...current, payment: existing, early_payment_discount: 0, idempotent_replay: true };
        }
      }

      if (invoice.status === 'cancelled' || invoice.cancelled_at) {
        throw new InvoiceError('INVOICE_CANCELLED', `Invoice ${invoice.invoice_number} is cancelled and cannot take a payment`, 409);
      }

      // ---- which wallet takes the money
      const wallet = await WalletService.resolvePaymentWallet(client, businessId, method, paymentData.wallet_id || null);

      // ---- payment date: business-local calendar date, never in the future, never before the invoice
      const tz = (await client.query(
        `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS db_today, COALESCE(timezone, 'UTC') AS tz FROM businesses WHERE id = $1`,
        [businessId]
      )).rows[0];
      const rawDate = paymentData.payment_date;
      let paidAtIso;
      let payDate;
      if (typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
        payDate = rawDate.trim();
        paidAtIso = `${payDate}T12:00:00.000Z`;
      } else {
        const parsed = rawDate ? new Date(rawDate) : new Date();
        if (Number.isNaN(parsed.getTime())) {
          throw new InvoiceError('INVALID_PAYMENT', 'payment_date is not a valid date', 400);
        }
        paidAtIso = parsed.toISOString();
        payDate = (await client.query(
          `SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD') AS d`,
          [paidAtIso, tz.tz]
        )).rows[0].d;
      }
      if (payDate > tz.db_today) {
        throw new InvoiceError('PAYMENT_DATE_IN_FUTURE', `Payment date ${payDate} is in the future`, 422);
      }
      const invoiceDay = (await client.query(
        `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d`,
        [invoice.invoice_date]
      )).rows[0].d;
      if (payDate < invoiceDay) {
        throw new InvoiceError('PAYMENT_DATE_BEFORE_INVOICE', `Payment date ${payDate} is before the invoice date ${invoiceDay}`, 422);
      }

      // ---- a draft invoice is issued first (the accrual entry), in this same transaction
      if (!invoice.issued_at) {
        await this.issueInvoice(invoice.id, userId, businessId, client);
        invoice = (await client.query(
          `SELECT * FROM invoices WHERE id = $1 AND business_id = $2`,
          [invoice.id, businessId]
        )).rows[0];
      }

      // ---- balance rules
      const total = centsFromDecimal(invoice.total_amount, 'total_amount');
      const paidBefore = centsFromDecimal(
        (await client.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS paid
             FROM invoice_payments WHERE invoice_id = $1 AND business_id = $2 AND status = 'recorded'`,
          [invoice.id, businessId]
        )).rows[0].paid,
        'recorded payments'
      );
      const outstanding = total - paidBefore;
      if (outstanding <= 0n) {
        throw new InvoiceError('INVOICE_NO_BALANCE', `Invoice ${invoice.invoice_number} has no outstanding balance`, 409);
      }
      if (amount > outstanding) {
        throw new InvoiceError(
          'INVOICE_OVERPAYMENT',
          `Payment ${centsToString(amount)} is more than the outstanding balance ${centsToString(outstanding)} on invoice ${invoice.invoice_number}`,
          422
        );
      }

      // ---- the payment row, then its ledger entry
      const amountText = centsToString(amount);
      const paymentId = (await client.query(
        `INSERT INTO invoice_payments (
           business_id, invoice_id, amount, payment_method, payment_date, wallet_id,
           idempotency_key, status, notes, created_by, reference
         ) VALUES ($1, $2, $3::numeric, $4, $5::timestamptz, $6, $7, 'recorded', $8, $9, $10)
         RETURNING id`,
        [
          businessId, invoice.id, amountText, method, paidAtIso, wallet.wallet_id,
          idempotencyKey, paymentData.notes || null, userId, paymentData.reference || null
        ]
      )).rows[0].id;

      const entry = await AccountingService.createJournalEntry(
        {
          business_id: businessId,
          description: `Payment received for invoice ${invoice.invoice_number}`,
          journal_date: payDate,
          reference_type: 'invoice_payment',
          reference_id: paymentId,
          lines: [
            {
              account_code: wallet.account_code,
              line_type: 'debit',
              amount: amountText,
              description: `Payment (${method}) for invoice ${invoice.invoice_number}`,
              wallet_id: wallet.wallet_id
            },
            {
              account_code: INVOICE_ACCOUNTS.receivable,
              line_type: 'credit',
              amount: amountText,
              description: `Payment applied to invoice ${invoice.invoice_number}`
            }
          ]
        },
        userId,
        client
      );

      await client.query(
        `UPDATE invoice_payments SET journal_entry_id = $2 WHERE id = $1`,
        [paymentId, entry.journal_entry.id]
      );

      // ---- the invoice: amount_paid is the sum of recorded payments; status is derived
      const paidAfter = paidBefore + amount;
      const newStatus = paidAfter === total ? 'paid' : 'partially_paid';
      await client.query(
        `UPDATE invoices
            SET amount_paid = $2::numeric,
                status = $3,
                payment_method = $4,
                payment_date = $5::timestamptz,
                updated_at = NOW()
          WHERE id = $1`,
        [invoice.id, centsToString(paidAfter), newStatus, method, paidAtIso]
      );

      if (ownsTransaction) await client.query('COMMIT');
      else await client.query('RELEASE SAVEPOINT record_payment');
      finished = true;

      const updated = await this.getInvoiceById(invoice.id, businessId, client);

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'invoice.payment_recorded',
        resourceType: 'invoice',
        resourceId: invoice.id,
        oldValues: { amount_paid: centsToString(paidBefore), status: invoice.status },
        newValues: {
          amount_paid: centsToString(paidAfter),
          status: newStatus,
          payment_id: paymentId,
          payment_amount: amountText,
          payment_method: method,
          wallet_id: wallet.wallet_id,
          journal_entry_id: entry.journal_entry.id
        }
      });

      log.info('Invoice payment recorded', {
        invoiceId: invoice.id,
        paymentId,
        amount: amountText,
        newStatus,
        businessId,
        userId
      });

      return {
        ...updated,
        payment: {
          id: paymentId,
          amount: amountText,
          payment_method: method,
          wallet_id: wallet.wallet_id,
          journal_entry_id: entry.journal_entry.id,
          payment_date: paidAtIso,
          reference: paymentData.reference || null
        },
        early_payment_discount: 0,
        idempotent_replay: false
      };

    } catch (error) {
      if (!finished) {
        try {
          await client.query(ownsTransaction ? 'ROLLBACK' : 'ROLLBACK TO SAVEPOINT record_payment');
        } catch (rollbackError) {
          log.error('Invoice payment: rollback failed', rollbackError);
        }
      }
      log.error('Invoice payment failed', error);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  },

/*<<<CONTROLLER_MAP>>>*/
      if (error.status && error.code) {
        return res.status(error.status).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }

      if (error.message.includes('not found')) {
        statusCode = 404;
      } else if (error.message.includes('amount') || error.message.includes('payment method')) {
/*<<<END>>>*/
