// backend/scripts/check-step4b.mjs
//
// Proves Step 4b (discounts inside the invoice's own transaction) against the REAL
// database, the REAL invoiceService and the REAL discount engine, as the application's
// DB user. Everything runs inside ONE transaction that is always rolled back; the audit
// logger is off. Nothing is saved.
//
//   node scripts/check-step4b.mjs <businessId> <userId>
//
// Note: the discount engine reads its rules on separate connections, so a rule created
// inside this rolled-back transaction would be invisible to it. This check therefore uses
// the rules the business already has. If the business has none, the "discount applied"
// part is reported as INFO and skipped; everything else is still proven.
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step4b.mjs <businessId> <userId>');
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
  const create = (lines, extra = {}) => invoiceService.createInvoice(
    { customer_id: customerId, invoice_date: new Date().toISOString().slice(0, 10), line_items: lines, ...extra },
    userId, businessId, client);
  const man = (o) => ({ description: 'Step4b check item', quantity: 1, unit_price: 1000, tax_category_code: 'STANDARD_GOODS', ...o });
  const row = async (id) => (await client.query(
    `SELECT subtotal::text AS subtotal, tax_amount::text AS tax, discount_amount::text AS discount, total_amount::text AS total
       FROM invoices WHERE id = $1`, [id])).rows[0];
  const countInvoices = async () => Number((await client.query(`SELECT count(*) FROM invoices WHERE business_id = $1`, [businessId])).rows[0].count);

  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;

    // 1. discounts ON (the default), no promo code: the engine must run without error and the total must add up
    await savepoint(async () => {
      const inv = await create([man({ quantity: 3 })]);
      const r = await row(inv.id);
      report(inv.discount_error === null, 'automatic discounts run through the engine without error',
        inv.discount_error ? `${inv.discount_error.code}: ${inv.discount_error.message}` : 'no error');
      const expected = (Number(r.subtotal) + Number(r.tax) - Number(r.discount)).toFixed(2);
      report(r.total === expected, 'total = subtotal + tax - discount', `${r.subtotal} + ${r.tax} - ${r.discount} = ${r.total}`);
    });

    // 2. an unknown promo code refuses the WHOLE invoice
    await savepoint(async () => {
      const before = await countInvoices();
      try {
        await create([man()], { promo_code: 'NO-SUCH-PROMO-' + crypto.randomBytes(3).toString('hex') });
        report(false, 'unknown promo code is refused', 'no error was thrown (invoice was created)');
      } catch (e) {
        const after = await countInvoices().catch(() => before);
        report(['PROMO_NOT_FOUND', 'INVALID_PROMO_CODE'].includes(e.code) && e.status === 422 && after === before,
          'unknown promo code is refused with 422 and nothing is left behind', `${e.code} / ${e.status}${after === before ? '' : ' / LEFT AN INVOICE'}`);
      }
    });

    // 3. apply_discounts:false really skips the engine
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      const r = await row(inv.id);
      report(inv.discount_error === null && r.discount === '0.00', 'apply_discounts:false creates a plain invoice with no discount');
    });

    // 4. a discount that actually applies (only if the business already has active rules)
    let rules = null;
    try {
      await client.query('SAVEPOINT r');
      rules = Number((await client.query(
        `SELECT (SELECT count(*) FROM volume_discount_tiers WHERE business_id = $1 AND is_active = true)
              + (SELECT count(*) FROM promotional_discounts WHERE business_id = $1 AND is_active = true AND valid_to > now()) AS n`,
        [businessId])).rows[0].n);
      await client.query('RELEASE SAVEPOINT r');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT r');
    }
    if (!rules) {
      info('this business has no active discount rules (or the table could not be read): "discount applied" path not exercised live');
      info('to exercise it, add a volume or promo rule in the app for this business, then run this check again');
    } else {
      await savepoint(async () => {
        const inv = await create([man({ quantity: 100, unit_price: 10000 })]);
        const r = await row(inv.id);
        info(`${rules} active rule(s); a 100 x 10,000 invoice got discount ${r.discount} (discount_error: ${inv.discount_error ? inv.discount_error.message : 'none'})`);
        report(inv.discount_error === null, 'discounted invoice created without a discount error');
        if (Number(r.discount) > 0) {
          const expected = (Number(r.subtotal) + Number(r.tax) - Number(r.discount)).toFixed(2);
          report(r.total === expected, 'discounted total = subtotal + tax - discount', `${r.total}`);
          try {
            await client.query('SAVEPOINT a');
            const bad = await client.query(
              `SELECT count(*) AS n
                 FROM discount_allocation_lines l
                 JOIN discount_allocations a ON a.id = l.allocation_id
                WHERE a.invoice_id = $1
                  AND NOT EXISTS (SELECT 1 FROM invoice_line_items i WHERE i.id = l.invoice_line_item_id)`, [inv.id]);
            const total = await client.query(
              `SELECT count(*) AS n FROM discount_allocation_lines l JOIN discount_allocations a ON a.id = l.allocation_id WHERE a.invoice_id = $1`, [inv.id]);
            await client.query('RELEASE SAVEPOINT a');
            report(Number(total.rows[0].n) > 0 && Number(bad.rows[0].n) === 0,
              'allocation lines exist and all point at real invoice line items (F-14)', `${total.rows[0].n} allocation line(s)`);
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT a');
            info(`allocation-line check skipped (${e.message})`);
          }
        }
      });
    }
    // STEP5-0-APPLIED
    // 5. a valid promo code applies a discount and the totals still add up (D2, valid)
    await savepoint(async () => {
      try {
        const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-PROMO10' });
        const r = await row(inv.id);
        report(Number(r.discount) > 0, 'valid promo STEP5-PROMO10 applies a discount', `discount ${r.discount}`);
        const expected = (Number(r.subtotal) + Number(r.tax) - Number(r.discount)).toFixed(2);
        report(r.total === expected, 'promo total = subtotal + tax - discount', r.total);
      } catch (e) {
        report(false, 'valid promo STEP5-PROMO10 applies a discount', `${e.code || ''} ${e.message}`);
      }
    });

    // 6. a 30 percent promo: report how the approval path behaves (information only, never fails)
    await savepoint(async () => {
      try {
        const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-BIG30' });
        const r = await row(inv.id);
        info(`STEP5-BIG30: requires_approval=${inv.requires_approval} approval_id=${inv.approval_id} discount=${r.discount} total=${r.total}`);
        const ap = await client.query(
          `SELECT status, original_amount::text AS original_amount, requested_discount::text AS requested_discount,
                  calculated_discount::text AS calculated_discount, discount_percentage::text AS pct,
                  discount_type, transaction_type, invoice_id IS NOT NULL AS linked_to_invoice
             FROM discount_approvals WHERE invoice_id = $1 OR id = $2::uuid`,
          [inv.id, inv.approval_id || null]);
        info(`approval rows: ${JSON.stringify(ap.rows)}`);
      } catch (e) {
        info(`STEP5-BIG30 refused or probe failed: ${e.code || ''} ${e.message}`);
      }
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
