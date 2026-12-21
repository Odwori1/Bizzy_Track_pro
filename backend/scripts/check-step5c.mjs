// backend/scripts/check-step5c.mjs
//
// Proves Step 5c (cancel an invoice) against the REAL database, the REAL invoiceService and the
// REAL discount engine, as the application's DB user. Everything runs inside ONE transaction that
// is always rolled back; the audit logger is off. Nothing is saved.
//
//   node scripts/check-step5c.mjs <businessId> <userId>
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step5c.mjs <businessId> <userId>');
  process.exit(2);
}

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { invoiceService } = await import('../app/services/invoiceService.js');
auditLogger.logAction = async () => {};

let passed = 0;
let failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};
const info = (msg) => console.log(`INFO  ${msg}`);

async function main() {
  const client = await getClient();
  const savepoint = async (fn) => {
    await client.query('SAVEPOINT s');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT s'); }
  };
  let customerId;
  const today = new Date().toISOString().slice(0, 10);
  const create = (lines, extra = {}) => invoiceService.createInvoice(
    { customer_id: customerId, invoice_date: today, line_items: lines, ...extra }, userId, businessId, client);
  const issue = (id) => invoiceService.issueInvoice(id, userId, businessId, client);
  const pay = (id, data) => invoiceService.recordPayment(id, data, userId, businessId, client);
  const cancel = (id, reason = null) => invoiceService.cancelInvoice(id, userId, businessId, reason, client);
  const man = (o) => ({ description: 'Step5c check item', quantity: 1, unit_price: 1000, tax_category_code: 'STANDARD_GOODS', ...o });
  const issued = async (unitPrice = 4000, extra = {}) => {
    const inv = await create([man({ unit_price: unitPrice })], { apply_discounts: false, ...extra });
    await issue(inv.id);
    return inv;
  };

  const entryRows = async (type, refId) => (await client.query(
    `SELECT a.account_code, l.line_type, l.amount::text AS amount
       FROM journal_entries e
       JOIN journal_entry_lines l ON l.journal_entry_id = e.id
       JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE e.business_id = $1 AND e.reference_type = $2 AND e.reference_id::text = $3::text`,
    [businessId, type, refId])).rows;
  const shape = (rows) => rows.map((r) => `${r.line_type === 'debit' ? 'Dr' : 'Cr'} ${r.account_code} ${r.amount}`).sort().join(' | ');
  const want = (...parts) => [...parts].sort().join(' | ');
  const snapshot = async (id) => {
    const s = (await client.query(
      `SELECT status, issued_at IS NOT NULL AS issued, cancelled_at IS NOT NULL AS cancelled,
              cancel_journal_entry_id IS NOT NULL AS has_cancel_entry, amount_paid::text AS paid
         FROM invoices WHERE id = $1`, [id])).rows[0];
    s.cancelEntries = (await entryRows('invoice_cancel', id)).length;
    return s;
  };

  // the call must be refused with this code and must leave the invoice exactly as it was
  const expectRefusal = async (name, code, id, fn) => {
    const before = JSON.stringify(await snapshot(id));
    try {
      await fn();
      report(false, name, 'it was accepted');
    } catch (e) {
      const unchanged = before === JSON.stringify(await snapshot(id));
      report(e.code === code && unchanged, name, `${e.code}${e.status ? ' / ' + e.status : ''}${unchanged ? '' : ' / STATE CHANGED'}`);
    }
  };

  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;

    // C1. a draft is cancelled with no ledger entry
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      const r = await cancel(inv.id);
      const s = await snapshot(inv.id);
      report(s.status === 'cancelled' && s.cancelled && !s.has_cancel_entry && r.cancel_entry === null
        && (await entryRows('invoice_issue', inv.id)).length === 0 && s.cancelEntries === 0,
        'C1 a draft is cancelled with no ledger entry');
    });

    // C2. an issued invoice is cancelled by the exact mirror entry
    await savepoint(async () => {
      const inv = await issued(4000);
      const r = await cancel(inv.id, 'customer withdrew');
      const rows = await entryRows('invoice_cancel', inv.id);
      report(shape(rows) === want('Cr 1200 4720.00', 'Dr 2120 720.00', 'Dr 4100 4000.00'),
        'C2 cancelling INV 4,720 posts the mirror Cr 1200 4,720 / Dr 2120 720 / Dr 4100 4,000', shape(rows));
      const s = await snapshot(inv.id);
      report(s.status === 'cancelled' && s.cancelled && s.has_cancel_entry && !!r.cancel_entry,
        'C2 the invoice is cancelled and linked to its cancel entry', r.cancel_entry?.reference_number);
      const leftover = (await client.query(
        `SELECT a.account_code, SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END)::text AS net
           FROM journal_entries e
           JOIN journal_entry_lines l ON l.journal_entry_id = e.id
           JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE e.business_id = $1 AND e.reference_type IN ('invoice_issue', 'invoice_cancel') AND e.reference_id::text = $2::text
          GROUP BY a.account_code HAVING SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END) <> 0`,
        [businessId, inv.id])).rows;
      report(leftover.length === 0, 'C2 issue plus cancel nets to zero on every account');
      // a cancelled invoice is final
      await expectRefusal('C2 a cancelled invoice cannot be cancelled again', 'INVOICE_ALREADY_CANCELLED', inv.id, () => cancel(inv.id));
      await expectRefusal('C2 a cancelled invoice cannot take a payment', 'INVOICE_CANCELLED', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash' }));
      await expectRefusal('C2 a cancelled invoice cannot be issued again', 'INVOICE_ALREADY_ISSUED', inv.id, () => issue(inv.id));
    });

    // C3. payments block the cancel
    await savepoint(async () => {
      const inv = await issued(4000);
      await pay(inv.id, { amount: 1000, payment_method: 'cash' });
      await expectRefusal('C3 a part-paid invoice cannot be cancelled (it needs a refund)', 'INVOICE_HAS_PAYMENTS', inv.id, () => cancel(inv.id));
      await pay(inv.id, { amount: 3720, payment_method: 'cash' });
      await expectRefusal('C3 a fully paid invoice cannot be cancelled', 'INVOICE_HAS_PAYMENTS', inv.id, () => cancel(inv.id));
    });

    // C4. a discounted invoice: the discount line is reversed and the allocation voided
    await savepoint(async () => {
      const inv = await create([man({ quantity: 100, unit_price: 10000 })]);
      if (Number((await client.query(`SELECT discount_amount::text AS d FROM invoices WHERE id = $1`, [inv.id])).rows[0].d) === 0) {
        info('C4 skipped: the volume tier did not apply'); return;
      }
      await issue(inv.id);
      await cancel(inv.id);
      report(shape(await entryRows('invoice_cancel', inv.id)) === want('Cr 1200 1130000.00', 'Cr 4111 50000.00', 'Dr 4100 1000000.00', 'Dr 2120 180000.00'),
        'C4 a discounted invoice is mirrored, including the discount line', shape(await entryRows('invoice_cancel', inv.id)));
      const al = (await client.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'VOID')::int AS voided
           FROM discount_allocations WHERE invoice_id = $1`, [inv.id])).rows[0];
      report(al.n > 0 && al.n === al.voided, 'C4 the discount allocations are voided', `${al.voided} of ${al.n}`);
    });

    // C5. the promo use counted at issue is given back
    await savepoint(async () => {
      const used = async () => Number((await client.query(
        `SELECT times_used FROM promotional_discounts WHERE business_id = $1 AND promo_code = 'STEP5-PROMO10'`, [businessId])).rows[0]?.times_used);
      const u0 = await used();
      if (Number.isNaN(u0)) { info('C5 skipped: promo STEP5-PROMO10 does not exist'); return; }
      const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-PROMO10' });
      await issue(inv.id);
      const u1 = await used();
      await cancel(inv.id);
      const u2 = await used();
      report(u1 === u0 + 1 && u2 === u0, 'C5 the promo use counted at issue is given back on cancel', `times_used ${u0} -> ${u1} -> ${u2}`);
    });

    // C6. a zero-total invoice has no entry to reverse
    await savepoint(async () => {
      const inv = await issued(0);
      await cancel(inv.id);
      const s = await snapshot(inv.id);
      report(s.status === 'cancelled' && s.cancelled && !s.has_cancel_entry && s.cancelEntries === 0,
        'C6 a zero-total issued invoice is cancelled with no entry');
    });

    // C7-C11. other refusals, each leaving the invoice exactly as it was
    await savepoint(async () => {
      const inv = await issued(4000);
      await client.query(`UPDATE invoices SET refunded_amount = 10, refund_status = 'PARTIAL' WHERE id = $1`, [inv.id]);
      await expectRefusal('C7 an invoice that already has a refund cannot be cancelled', 'INVOICE_HAS_REFUNDS', inv.id, () => cancel(inv.id));
    });
    await savepoint(async () => {
      try {
        await cancel(crypto.randomUUID());
        report(false, 'C8 an unknown invoice is refused', 'it was accepted');
      } catch (e) {
        report(e.code === 'INVOICE_NOT_FOUND' && e.status === 404, 'C8 an unknown invoice is refused with 404', `${e.code} / ${e.status}`);
      }
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'sent', amount_paid = 100 WHERE id = $1`, [inv.id]);
      await expectRefusal('C9 an unissued invoice with legacy money recorded is refused', 'INVOICE_HAS_LEGACY_PAYMENT', inv.id, () => cancel(inv.id));
    });
    await savepoint(async () => {
      const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-BIG30' });
      if (!inv.requires_approval) { info('C10 skipped: promo STEP5-BIG30 did not require approval'); return; }
      await cancel(inv.id);
      const ap = (await client.query(`SELECT status FROM discount_approvals WHERE id = $1`, [inv.approval_id])).rows[0];
      report(ap.status === 'cancelled', 'C10 cancelling an invoice cancels its pending discount approval', ap.status);
    });

    // C11. a filed VAT return blocks the cancel of an issued invoice, but not of an unissued one
    await savepoint(async () => {
      const inv = await issued(4000);
      const draft = await create([man()], { apply_discounts: false });
      try {
        await client.query('SAVEPOINT v');
        await client.query(
          `INSERT INTO vat_returns (business_id, return_number, return_type, period_start, period_end, due_date, status)
           VALUES ($1, $2, 'monthly', date_trunc('month', CURRENT_DATE)::date,
                   (date_trunc('month', CURRENT_DATE) + interval '1 month' - interval '1 day')::date,
                   (date_trunc('month', CURRENT_DATE) + interval '1 month' + interval '20 days')::date, 'submitted')`,
          [businessId, `STEP5C-${crypto.randomBytes(4).toString('hex')}`]);
        await client.query('RELEASE SAVEPOINT v');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT v');
        info(`C11 skipped: could not create a VAT return in this business (${e.message})`);
        return;
      }
      await expectRefusal('C11 an issued invoice inside a submitted VAT return cannot be cancelled', 'INVOICE_IN_FILED_RETURN', inv.id, () => cancel(inv.id));
      await cancel(draft.id);
      report((await snapshot(draft.id)).cancelled, 'C11 an unissued invoice in the same period can still be cancelled');
    });

    // C12. reconciliation: after issuing three and cancelling one, 1200 equals the open balances
    await savepoint(async () => {
      const a = await issued(4000);
      const b = await issued(2500);
      const c = await issued(1000);
      await cancel(b.id);
      const ids = [a.id, b.id, c.id];
      const r = (await client.query(
        `WITH ids AS (SELECT unnest($2::uuid[]) AS id),
              led AS (
                SELECT SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END) AS net
                  FROM journal_entries e
                  JOIN journal_entry_lines l ON l.journal_entry_id = e.id
                  JOIN chart_of_accounts a ON a.id = l.account_id
                 WHERE e.business_id = $1 AND a.account_code = '1200'
                   AND e.reference_type IN ('invoice_issue', 'invoice_cancel')
                   AND e.reference_id::text IN (SELECT id::text FROM ids))
         SELECT COALESCE((SELECT net FROM led), 0) =
                (SELECT COALESCE(SUM(balance_due), 0) FROM invoices WHERE id IN (SELECT id FROM ids) AND status <> 'cancelled') AS ok`,
        [businessId, ids])).rows[0];
      report(r.ok, 'C12 ledger 1200 equals the open balances after issuing three invoices and cancelling one');
    });

    // C13. a closed accounting period refuses the cancel (kept last: it closes the current month)
    await savepoint(async () => {
      const inv = await issued(4000);
      await client.query(
        `INSERT INTO accounting_periods (business_id, period_name, period_type, start_date, end_date, status)
         VALUES ($1, 'STEP5C-CHECK closed', 'MONTHLY', date_trunc('month', CURRENT_DATE)::date,
                 (date_trunc('month', CURRENT_DATE) + interval '1 month' - interval '1 day')::date, 'CLOSED')`,
        [businessId]);
      await expectRefusal('C13 a closed accounting period refuses the cancel and leaves the invoice issued', 'PERIOD_LOCKED', inv.id, () => cancel(inv.id));
    });
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

try {
  await requestContext.run({ businessId, userId }, main);
} catch (e) {
  failed++;
  console.error('ABORTED:', e.message);
}
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
