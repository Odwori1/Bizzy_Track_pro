// backend/scripts/check-step4a.mjs
//
// Proves Step 4a against the REAL database and the REAL invoiceService, as the
// application's DB user with row-level security. Every invoice below is created
// inside ONE transaction that is always rolled back; the audit logger is off.
// Nothing is saved (invoice numbers are not consumed either).
//
//   node scripts/check-step4a.mjs <businessId> <userId>
//
// The business needs at least one customer. A service is optional.
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step4a.mjs <businessId> <userId>');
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

// an invoice date in the previous month, to prove tax_period follows the INVOICE month
const prev = new Date(); prev.setUTCDate(15); prev.setUTCMonth(prev.getUTCMonth() - 1);
const invoiceDate = prev.toISOString().slice(0, 10);
const expectedPeriod = `${invoiceDate.slice(0, 7)}-01`;

async function main() {
  const client = await getClient();
  const savepoint = async (fn) => {
    await client.query('SAVEPOINT s');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT s'); }
  };
  const create = (lines, extra = {}) => invoiceService.createInvoice(
    { customer_id: customerId, invoice_date: invoiceDate, apply_discounts: false, line_items: lines, ...extra },
    userId, businessId, client);
  const man = (o) => ({ description: 'Step4a check item', quantity: 1, unit_price: 1000, tax_category_code: 'STANDARD_GOODS', ...o });
  const summary = async (id) => (await client.query(
    `SELECT i.subtotal::text AS subtotal, i.tax_amount::text AS tax, i.total_amount::text AS total, i.tax_rate::text AS rate,
            (SELECT SUM(total_price)::text FROM invoice_line_items WHERE invoice_id = i.id) AS lines_total,
            (SELECT SUM(tax_amount)::text FROM invoice_line_items WHERE invoice_id = i.id) AS lines_tax
       FROM invoices i WHERE i.id = $1`, [id])).rows[0];
  const taxRows = async (id) => (await client.query(
    `SELECT tt.tax_code, x.tax_period::text AS period, x.tax_amount::text AS tax
       FROM transaction_taxes x LEFT JOIN tax_types tt ON tt.id = x.tax_type_id
      WHERE x.transaction_id = $1`, [id])).rows;
  const countInvoices = async () => Number((await client.query(`SELECT count(*) FROM invoices WHERE business_id = $1`, [businessId])).rows[0].count);

  let customerId;
  try {
    await client.query('BEGIN');

    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;
    await client.query(`UPDATE customers SET customer_type = 'company' WHERE id = $1`, [customerId]); // rolled back

    // 1. company customer, goods: VAT only, exact header, VAT tax row in the invoice month
    await savepoint(async () => {
      const inv = await create([man({ quantity: 3, unit_price: 1000 })]);
      const s = await summary(inv.id);
      report(s.subtotal === '3000.00' && s.tax === '540.00' && s.total === '3540.00',
        'company customer, goods: 3000 + 18% VAT 540 = 3540 (no 6% withholding)', `${s.subtotal} / ${s.tax} / ${s.total}`);
      report(s.subtotal === s.lines_total && s.tax === s.lines_tax, 'header subtotal and tax equal the sum of the stored lines');
      const t = await taxRows(inv.id);
      report(t.length === 1 && t[0].tax_code === 'VAT_STD', 'one tax row, type VAT_STD (not WHT_GOODS)', JSON.stringify(t));
      report(t[0]?.period === expectedPeriod, 'tax_period is the invoice month', `${t[0]?.period} (expected ${expectedPeriod})`);
    });

    // 2. services at a size that used to trigger 6% withholding
    await savepoint(async () => {
      const inv = await create([man({ tax_category_code: 'SERVICES', unit_price: 5000000 })]);
      const s = await summary(inv.id);
      report(s.tax === '900000.00' && s.total === '5900000.00', 'company customer, 5,000,000 services: VAT 900,000, total 5,900,000', `${s.tax} / ${s.total}`);
    });

    // 3. rounding-hostile
    await savepoint(async () => {
      const inv = await create([man({ quantity: 3, unit_price: 33.33 })]);
      const s = await summary(inv.id);
      report(s.subtotal === '99.99' && s.tax === '18.00' && s.total === '117.99' && s.subtotal === s.lines_total && s.tax === s.lines_tax,
        '3 x 33.33 at 18%: 99.99 + 18.00 = 117.99, header equals lines', `${s.subtotal} / ${s.tax} / ${s.total}`);
    });

    // 4. D7: a 150,000,000 line
    await savepoint(async () => {
      const inv = await create([man({ unit_price: 150000000 })]);
      const s = await summary(inv.id);
      report(s.subtotal === '150000000.00' && s.total === '177000000.00', 'D7: 150,000,000 line saves exactly', `${s.subtotal} / ${s.total}`);
    });

    // 5. D8: zero-price and zero-total invoices; zero tax stored as 0, not NULL
    await savepoint(async () => {
      const inv = await create([man({ unit_price: 0, description: 'Free item' })]);
      const s = await summary(inv.id);
      report(s.subtotal === '0.00' && s.tax === '0.00' && s.total === '0.00' && s.rate === '0.00',
        'D8: zero-price line gives a zero-total invoice (no divide-by-zero)', `${s.subtotal} / ${s.tax} / ${s.total} / rate ${s.rate}`);
    });
    await savepoint(async () => {
      const inv = await create([man({ tax_category_code: undefined, tax_rate: 0, unit_price: 1000 })]);
      const { rows } = await client.query(`SELECT tax_rate::text AS rate, tax_amount::text AS tax FROM invoice_line_items WHERE invoice_id = $1`, [inv.id]);
      report(rows[0].rate === '0.00' && rows[0].tax === '0.00', 'zero tax is stored as 0.00, not NULL (F-45)', `${rows[0].rate} / ${rows[0].tax}`);
    });

    // 6. service line (if the business has one)
    const svc = await client.query(`SELECT id FROM services WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (svc.rows.length) {
      await savepoint(async () => {
        const inv = await create([{ description: 'Service line', quantity: 1, unit_price: 2000, service_id: svc.rows[0].id }]);
        const t = await taxRows(inv.id);
        report(t.length === 1 && t[0].tax_code === 'VAT_STD', 'service line: VAT row recorded', JSON.stringify(t));
      });
    } else {
      console.log('SKIP  service-line test (no services in this business)');
    }

    // 7. forced failures: named code, no invoice left behind
    const expectFail = async (name, code, lines, extra = {}) => savepoint(async () => {
      const before = await countInvoices();
      try {
        await create(lines, extra);
        report(false, name, 'no error was thrown');
      } catch (e) {
        const after = await countInvoices().catch(() => before);
        report(e.code === code && after === before, name, `got ${e.code}${after === before ? ', nothing left behind' : ', LEFT AN INVOICE'}`);
      }
    });
    await expectFail('unknown customer is refused', 'CUSTOMER_NOT_FOUND', [man()], { customer_id: crypto.randomUUID() });
    await expectFail('unknown service is refused (no cross-business ids)', 'SERVICE_NOT_FOUND',
      [{ description: 'x', quantity: 1, unit_price: 10, service_id: crypto.randomUUID() }]);
    await expectFail('unknown product is refused', 'PRODUCT_NOT_FOUND',
      [{ description: 'x', quantity: 1, unit_price: 10, product_id: crypto.randomUUID() }]);
    await expectFail('negative price is refused', 'INVALID_INVOICE', [man({ unit_price: -5 })]);
    await expectFail('zero quantity is refused', 'INVALID_INVOICE', [man({ quantity: 0 })]);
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
