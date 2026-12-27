//   node scripts/check-stepS1.mjs <businessId> <userId>     always rolled back
import dotenv from 'dotenv';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-stepS1.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { invoiceService } = await import('../app/services/invoiceService.js');
auditLogger.logAction = async () => {};

let passed = 0, failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`);
};

async function main() {
  const client = await getClient();
  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  try {
    await client.query('BEGIN');
    const customer = await one('SELECT id FROM customers WHERE business_id = $1 LIMIT 1', [businessId]);
    const bank = await one(
      `SELECT w.id FROM money_wallets w JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active AND ca.account_code = '1120' ORDER BY w.name LIMIT 1`, [businessId]);
    const sku = `STEPS1-${Date.now()}`;
    const item = (await one(
      `INSERT INTO inventory_items (business_id, name, sku, cost_price, selling_price, current_stock)
       VALUES ($1, 'StepS1 goods', $2, 100, 150, 10) RETURNING id`, [businessId, sku])).id;
    const product = (await one(
      `INSERT INTO products (business_id, name, sku, cost_price, selling_price, current_stock, inventory_item_id)
       VALUES ($1, 'StepS1 goods', $2, 100, 150, 10, $3) RETURNING id`, [businessId, sku, item])).id;

    const create = async (quantity) => (await invoiceService.createInvoice({
      customer_id: customer.id, apply_discounts: false,
      line_items: [{ description: 'StepS1 goods', product_id: product, quantity, unit_price: 150 }]
    }, userId, businessId, client)).id;
    const issue = (id) => invoiceService.issueInvoice(id, userId, businessId, client);
    const stock = async () => {
      const i = await one('SELECT current_stock, cost_price FROM inventory_items WHERE id = $1', [item]);
      const p = await one('SELECT current_stock FROM products WHERE id = $1', [product]);
      return `${i.current_stock} @ ${i.cost_price}, product ${Number(p.current_stock)}`;
    };
    const entry = async (type, id) => (await client.query(
      `SELECT a.account_code || ' ' || l.line_type || ' ' || l.amount AS t
         FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE e.business_id = $1 AND e.reference_type = $2 AND e.reference_id::text = $3 ORDER BY 1`,
      [businessId, type, id])).rows.map((r) => r.t).join(' | ');
    const is = async (name, expected) => { const got = await stock(); report(got === expected, name, got); };

    const a = await create(3);
    await is('S1 a draft moves no stock', '10.00 @ 100.00, product 10');
    await issue(a);
    await is('S2 issue takes the goods out', '7.00 @ 100.00, product 7');
    let lines = await entry('invoice_cogs', a);
    report(lines === '1300 credit 300.00 | 5100 debit 300.00', 'S3 cost of sales entry', lines);
    await invoiceService.cancelInvoice(a, userId, businessId, 'check', client);
    await is('S4 cancel puts them back', '10.00 @ 100.00, product 10');
    lines = await entry('invoice_cogs_cancel', a);
    report(lines === '1300 debit 300.00 | 5100 credit 300.00', 'S5 cost entry reversed', lines);

    const big = await create(20);
    try { await issue(big); report(false, 'S6 selling more than is held', 'it was accepted'); }
    catch (e) { report(e.code === 'INSUFFICIENT_STOCK', 'S6 selling more than is held is refused', e.code || e.message); }
    const row = await one('SELECT issued_at FROM invoices WHERE id = $1', [big]);
    report(row.issued_at === null && await entry('invoice_issue', big) === '' && await entry('invoice_cogs', big) === '',
      'S7 the refusal leaves nothing behind');
    await is('S8 and stock untouched', '10.00 @ 100.00, product 10');

    const paid = await create(3);
    await invoiceService.recordPayment(paid,
      { amount: 100, payment_method: 'bank_transfer', wallet_id: bank.id }, userId, businessId, client);
    await is('S9 paying a draft issues it and moves stock once', '7.00 @ 100.00, product 7');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
