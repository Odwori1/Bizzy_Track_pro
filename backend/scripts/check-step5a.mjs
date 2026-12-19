// backend/scripts/check-step5a.mjs
//
// Proves Step 5a (issue an invoice) against the REAL database, the REAL invoiceService and the
// REAL discount engine, as the application's DB user. Everything runs inside ONE transaction that
// is always rolled back; the audit logger is off. Nothing is saved.
//
//   node scripts/check-step5a.mjs <businessId> <userId>
//
// Needs the STEP5 fixtures in the test business (a service, a volume tier, and the promos
// STEP5-PROMO10 and STEP5-BIG30). A case whose fixture is missing is reported as INFO and skipped.
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step5a.mjs <businessId> <userId>');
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
  const man = (o) => ({ description: 'Step5a check item', quantity: 1, unit_price: 1000, tax_category_code: 'STANDARD_GOODS', ...o });

  const state = async (id) => (await client.query(
    `SELECT status, issued_at IS NOT NULL AS issued, issue_journal_entry_id,
            subtotal::text AS subtotal, tax_amount::text AS tax,
            discount_amount::text AS discount, total_amount::text AS total
       FROM invoices WHERE id = $1`, [id])).rows[0];
  const entryRows = async (id) => (await client.query(
    `SELECT e.id AS entry_id, a.account_code, l.line_type, l.amount::text AS amount
       FROM journal_entries e
       JOIN journal_entry_lines l ON l.journal_entry_id = e.id
       JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE e.business_id = $1 AND e.reference_type = 'invoice_issue' AND e.reference_id::text = $2::text`,
    [businessId, id])).rows;
  const shape = (rows) => rows.map((r) => `${r.line_type === 'debit' ? 'Dr' : 'Cr'} ${r.account_code} ${r.amount}`).sort().join(' | ');
  const want = (...parts) => [...parts].sort().join(' | ');

  // the call must be refused with this code and must change nothing
  const expectRefusal = async (name, code, id, fn) => {
    const before = await state(id);
    const countBefore = (await entryRows(id)).length;
    try {
      await fn();
      report(false, name, 'it was accepted');
    } catch (e) {
      const after = await state(id);
      const countAfter = (await entryRows(id)).length;
      const unchanged = after.issued === before.issued && countAfter === countBefore;
      report(e.code === code && unchanged, name, `${e.code}${e.status ? ' / ' + e.status : ''}${unchanged ? '' : ' / STATE CHANGED'}`);
    }
  };

  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;

    // T1. the worked example, and the rules for an invoice that is already issued
    await savepoint(async () => {
      const inv = await create([man({ unit_price: 4000 })], { apply_discounts: false });
      const issued = await issue(inv.id);
      const s = await state(inv.id);
      const rows = await entryRows(inv.id);
      report(shape(rows) === want('Dr 1200 4720.00', 'Cr 4100 4000.00', 'Cr 2120 720.00'),
        'T1 worked example (4,000 + 720 VAT) posts Dr 1200 4,720 / Cr 4100 4,000 / Cr 2120 720', shape(rows));
      report(s.issued === true && s.status === 'sent' && rows.length > 0 && s.issue_journal_entry_id === rows[0].entry_id,
        'T1 invoice is marked issued, status sent, and linked to its entry');
      report(!!issued.issue_entry && /^JE-\d{8}-[0-9A-F]{8}$/.test(issued.issue_entry.reference_number),
        'T1 the response carries the entry reference', issued.issue_entry?.reference_number);
      await expectRefusal('T1 issuing the same invoice twice is refused', 'INVOICE_ALREADY_ISSUED', inv.id, () => issue(inv.id));
    });

    // T2. product and service lines go to different revenue accounts
    await savepoint(async () => {
      const svc = (await client.query(`SELECT id FROM services WHERE business_id = $1 AND is_active ORDER BY name LIMIT 1`, [businessId])).rows[0];
      if (!svc) { info('T2 skipped: the test business has no active service'); return; }
      const inv = await create([
        man({ unit_price: 1000 }),
        { description: 'Service line', quantity: 1, unit_price: 2000, service_id: svc.id },
        man({ description: 'Manual line in a service category', unit_price: 500, tax_category_code: 'SERVICES' })
      ], { apply_discounts: false });
      await issue(inv.id);
      report(shape(await entryRows(inv.id)) === want('Dr 1200 4130.00', 'Cr 4100 1000.00', 'Cr 4200 2500.00', 'Cr 2120 630.00'),
        'T2 goods 1,000 -> 4100; service line 2,000 and a manual SERVICES line 500 -> 4200; VAT 630 -> 2120',
        shape(await entryRows(inv.id)));
    });

    // T3. rounding-hostile amounts still balance
    await savepoint(async () => {
      const inv = await create([man({ quantity: 3, unit_price: 33.33 })], { apply_discounts: false });
      await issue(inv.id);
      report(shape(await entryRows(inv.id)) === want('Dr 1200 117.99', 'Cr 4100 99.99', 'Cr 2120 18.00'),
        'T3 3 x 33.33 at 18% (99.99 + 18.00 = 117.99) posts balanced', shape(await entryRows(inv.id)));
    });

    // T4. a zero-total invoice is issued with no entry
    await savepoint(async () => {
      const inv = await create([man({ unit_price: 0 })], { apply_discounts: false });
      const issued = await issue(inv.id);
      const s = await state(inv.id);
      report(s.issued === true && s.status === 'sent' && s.issue_journal_entry_id === null && (await entryRows(inv.id)).length === 0 && issued.issue_entry === null,
        'T4 a zero-total invoice is issued with no journal entry');
    });

    // T5. a volume discount is posted to its own discount account and the allocation is linked
    await savepoint(async () => {
      const inv = await create([man({ quantity: 100, unit_price: 10000 })]);
      const s0 = await state(inv.id);
      if (Number(s0.discount) === 0) { info('T5 skipped: the volume tier did not apply (is the STEP5 volume tier active?)'); return; }
      await issue(inv.id);
      const rows = await entryRows(inv.id);
      report(shape(rows) === want('Dr 1200 1130000.00', 'Dr 4111 50000.00', 'Cr 4100 1000000.00', 'Cr 2120 180000.00'),
        'T5 100 x 10,000 with the 5% volume discount posts Dr 1200 / Dr 4111 discount / Cr 4100 / Cr 2120', shape(rows));
      const al = (await client.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE journal_entry_id = $2)::int AS linked
           FROM discount_allocations WHERE invoice_id = $1 AND status <> 'VOID'`, [inv.id, rows[0].entry_id])).rows[0];
      report(al.n > 0 && al.n === al.linked, 'T5 the discount allocation is linked to the issue entry', `${al.linked} of ${al.n}`);
    });

    // T6. a promo code posts to 4113 and its usage is counted once, at issue (D6)
    await savepoint(async () => {
      const used = async () => Number((await client.query(
        `SELECT times_used FROM promotional_discounts WHERE business_id = $1 AND promo_code = 'STEP5-PROMO10'`, [businessId])).rows[0]?.times_used);
      const u0 = await used();
      if (Number.isNaN(u0)) { info('T6 skipped: promo STEP5-PROMO10 does not exist'); return; }
      const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-PROMO10' });
      const u1 = await used();
      await issue(inv.id);
      const u2 = await used();
      report(shape(await entryRows(inv.id)) === want('Dr 1200 10800.00', 'Dr 4113 1000.00', 'Cr 4100 10000.00', 'Cr 2120 1800.00'),
        'T6 promo 10% on 10,000 posts Dr 1200 10,800 / Dr 4113 1,000 / Cr 4100 10,000 / Cr 2120 1,800', shape(await entryRows(inv.id)));
      report(u2 - u1 === 1, 'T6 promo usage is counted once, at issue (D6)', `times_used ${u0} -> ${u1} (created) -> ${u2} (issued)`);
      if (u1 !== u0) info('the discount engine already counts promo usage at creation; reconcile before usage is counted in two places');
    });

    // T7-T9. discount approval states
    await savepoint(async () => {
      const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-BIG30' });
      if (!inv.requires_approval) { info('T7-T9 skipped: promo STEP5-BIG30 did not require approval'); return; }
      await expectRefusal('T7 a discount waiting for approval blocks the issue', 'DISCOUNT_APPROVAL_PENDING', inv.id, () => issue(inv.id));
      await client.query(`UPDATE discount_approvals SET status = 'approved' WHERE id = $1`, [inv.approval_id]);
      await expectRefusal('T8 an approved discount that was never applied blocks the issue', 'DISCOUNT_APPROVAL_NOT_APPLIED', inv.id, () => issue(inv.id));
      await client.query(`UPDATE discount_approvals SET status = 'rejected' WHERE id = $1`, [inv.approval_id]);
      await issue(inv.id);
      report(shape(await entryRows(inv.id)) === want('Dr 1200 11800.00', 'Cr 4100 10000.00', 'Cr 2120 1800.00'),
        'T9 a rejected discount issues at full price', shape(await entryRows(inv.id)));
    });

    // T10-T14. state and integrity rules
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1`, [inv.id]);
      await expectRefusal('T10 a cancelled invoice cannot be issued', 'INVOICE_CANCELLED', inv.id, () => issue(inv.id));
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'paid', amount_paid = total_amount WHERE id = $1`, [inv.id]);
      await expectRefusal('T11 a legacy paid invoice that was never issued is refused', 'INVALID_INVOICE_STATE', inv.id, () => issue(inv.id));
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'sent', amount_paid = 100 WHERE id = $1`, [inv.id]);
      await expectRefusal('T12 an invoice with legacy money already recorded is refused', 'INVOICE_HAS_LEGACY_PAYMENT', inv.id, () => issue(inv.id));
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [inv.id]);
      await issue(inv.id);
      report(shape(await entryRows(inv.id)) === want('Dr 1200 1180.00', 'Cr 4100 1000.00', 'Cr 2120 180.00'),
        'T13 a legacy unissued "sent" invoice whose header equals its lines can be issued', shape(await entryRows(inv.id)));
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET total_amount = total_amount + 1 WHERE id = $1`, [inv.id]);
      await expectRefusal('T14 a header that does not equal its lines is refused', 'INVOICE_TOTALS_MISMATCH', inv.id, () => issue(inv.id));
    });
    await savepoint(async () => {
      try {
        await issue(crypto.randomUUID());
        report(false, 'T15 an unknown invoice id is refused', 'it was accepted');
      } catch (e) {
        report(e.code === 'INVOICE_NOT_FOUND' && e.status === 404, 'T15 an unknown invoice id is refused with 404', `${e.code} / ${e.status}`);
      }
    });

    // T16. reconciliation across several issued invoices (report checks 1, 2 and 3)
    await savepoint(async () => {
      const a = await create([man({ unit_price: 4000 })], { apply_discounts: false });
      const b = await create([man({ quantity: 3, unit_price: 33.33 })], { apply_discounts: false });
      const c = await create([man({ quantity: 100, unit_price: 10000 })]);
      const ids = [a.id, b.id, c.id];
      for (const id of ids) await issue(id);
      const r = (await client.query(
        `WITH ids AS (SELECT unnest($2::uuid[]) AS id),
              led AS (
                SELECT a.account_code,
                       SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END) AS net
                  FROM journal_entries e
                  JOIN journal_entry_lines l ON l.journal_entry_id = e.id
                  JOIN chart_of_accounts a ON a.id = l.account_id
                 WHERE e.business_id = $1 AND e.reference_type = 'invoice_issue'
                   AND e.reference_id::text IN (SELECT id::text FROM ids)
                 GROUP BY a.account_code),
              inv AS (SELECT SUM(total_amount) AS total, SUM(tax_amount) AS tax, SUM(subtotal) AS subtotal,
                             SUM(discount_amount) AS discount
                        FROM invoices WHERE id IN (SELECT id FROM ids))
         SELECT COALESCE((SELECT net FROM led WHERE account_code = '1200'), 0) = (SELECT total FROM inv) AS receivable_ok,
                COALESCE((SELECT -net FROM led WHERE account_code = '2120'), 0) = (SELECT tax FROM inv) AS vat_ok,
                COALESCE((SELECT -SUM(net) FROM led WHERE account_code LIKE '4%'), 0) = (SELECT subtotal - discount FROM inv) AS revenue_ok,
                COALESCE((SELECT SUM(net) FROM led), 0) = 0 AS balanced_ok`,
        [businessId, ids])).rows[0];
      report(r.receivable_ok, 'T16 ledger 1200 equals the sum of the issued invoice totals');
      report(r.vat_ok, 'T16 credits to 2120 equal the sum of the invoice tax');
      report(r.revenue_ok, 'T16 revenue minus discounts equals subtotal minus discount');
      report(r.balanced_ok, 'T16 every issue entry balances (total debits = total credits)');
    });

    // T17. a closed accounting period refuses the issue (kept last: it closes the current month)
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(
        `INSERT INTO accounting_periods (business_id, period_name, period_type, start_date, end_date, status)
         VALUES ($1, 'STEP5A-CHECK closed', 'MONTHLY', date_trunc('month', CURRENT_DATE)::date,
                 (date_trunc('month', CURRENT_DATE) + interval '1 month' - interval '1 day')::date, 'CLOSED')`,
        [businessId]);
      await expectRefusal('T17 a closed accounting period refuses the issue', 'PERIOD_LOCKED', inv.id, () => issue(inv.id));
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
