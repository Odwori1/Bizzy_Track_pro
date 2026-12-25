//   node scripts/check-stepP2.mjs <businessId> <userId>     always rolled back
import dotenv from 'dotenv';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-stepP2.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { PurchaseOrderService: PO } = await import('../app/services/purchaseOrderService.js');
auditLogger.logAction = async () => {};

let passed = 0, failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};

async function main() {
  const client = await getClient();
  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  try {
    await client.query('BEGIN');
    const supplier = await one('SELECT id FROM suppliers WHERE business_id = $1 LIMIT 1', [businessId]);
    const bank = await one(
      `SELECT w.id FROM money_wallets w JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active AND ca.account_code = '1120' ORDER BY w.name LIMIT 1`, [businessId]);
    let n = 0;
    const newItem = async () => (await one(
      `INSERT INTO inventory_items (business_id, name, sku, cost_price, selling_price, current_stock)
       VALUES ($1, 'StepP2 item', $2, 100, 150, 10) RETURNING id`, [businessId, `STEPP2-${Date.now()}-${n++}`])).id;
    const newOrder = async (itemId, unitCost = 120) => {
      const po = await PO.createPurchaseOrder(businessId, {
        supplier_id: supplier.id, order_date: new Date(Date.now() - 864e5).toISOString().slice(0, 10),
        items: [{ inventory_item_id: itemId, item_name: 'StepP2 item', quantity: 20, unit_cost: unitCost, total_cost: 20 * unitCost }]
      }, userId, client);
      await client.query(`UPDATE purchase_orders SET status = 'confirmed' WHERE id = $1`, [po.id]);
      const line = await one('SELECT id FROM purchase_order_items WHERE purchase_order_id = $1', [po.id]);
      return { id: po.id, line: line.id };
    };
    const stock = (id) => one('SELECT current_stock, cost_price FROM inventory_items WHERE id = $1', [id]);
    const receive = (po, data = {}) => PO.receivePurchaseOrder(businessId, po.id, userId, data, client);
    const cancel = (po) => PO.cancelPurchaseOrder(businessId, po.id, userId, 'check', client);
    const pay = (po, amount) => PO.payPurchaseOrder(businessId, po.id,
      { amount, payment_method: 'bank', wallet_id: bank.id }, userId, client);
    const lines = async (entryId) => (await client.query(
      `SELECT a.account_code || ' ' || l.line_type || ' ' || l.amount AS t FROM journal_entry_lines l
         JOIN chart_of_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY 1`,
      [entryId])).rows.map((r) => r.t).join(' | ');
    const counts = async () => JSON.stringify(await one(
      `SELECT (SELECT count(*) FROM journal_entries WHERE business_id = $1) AS e,
              (SELECT count(*) FROM inventory_transactions WHERE business_id = $1) AS t,
              (SELECT count(*) FROM purchase_order_receipts WHERE business_id = $1) AS r`, [businessId]));
    const refused = async (name, code, fn) => {
      const before = await counts();
      try { await fn(); report(false, name, 'it was accepted'); }
      catch (e) { report(e.code === code && before === await counts(), name, e.code || e.message); }
    };

    const item = await newItem();
    const po = await newOrder(item);
    const half = { items: [{ item_id: po.line, quantity: 10 }], idempotency_key: 'p2-key' };
    const first = await receive(po, half);
    let s = await stock(item);
    report(first.order.status === 'partially_received', 'R1 half received gives partially_received');
    report(s.current_stock === '20.00' && s.cost_price === '110.00', 'R2 stock and weighted cost',
      `${s.current_stock} @ ${s.cost_price}`);
    const entry = await lines(first.receipt.journal_entry_id);
    report(entry === '1300 debit 1200.00 | 2100 credit 1200.00', 'R3 receipt entry', entry);
    const replay = await receive(po, half);
    s = await stock(item);
    report(replay.idempotent_replay && s.current_stock === '20.00', 'R4 a retry receives nothing new');
    await refused('R5 receiving too much', 'PO_OVER_RECEIPT', () => receive(po, { items: [{ item_id: po.line, quantity: 11 }] }));
    await refused('R6 paying for goods not received', 'PO_OVERPAYMENT', () => pay(po, 1500));
    report((await pay(po, 200)).order_update.payment_status === 'partial', 'R7 received goods can be part paid');
    await refused('R8 a paid order cannot be cancelled', 'PO_HAS_PAYMENTS', () => cancel(po));
    const rest = await receive(po);
    s = await stock(item);
    report(rest.order.status === 'received' && s.current_stock === '30.00' && s.cost_price === '113.33',
      'R9 the rest arrives', `${s.current_stock} @ ${s.cost_price}`);

    const open = await cancel(await newOrder(await newItem()));
    report(open.order.status === 'cancelled' && open.order.cancel_journal_entry_id === null,
      'C1 an unreceived order cancels with no entry');

    const item2 = await newItem();
    const po2 = await newOrder(item2, 130);
    await receive(po2);
    const gone = await cancel(po2);
    s = await stock(item2);
    report(s.current_stock === '10.00' && s.cost_price === '100.00', 'C2 stock and cost go back',
      `${s.current_stock} @ ${s.cost_price}`);
    const reversal = await lines(gone.order.cancel_journal_entry_id);
    report(reversal === '1300 credit 2600.00 | 2100 debit 2600.00', 'C3 reversing entry', reversal);
    await refused('C4 cancelling twice', 'PO_ALREADY_CANCELLED', () => cancel(po2));

    const item3 = await newItem();
    const po3 = await newOrder(item3, 130);
    await receive(po3);
    await client.query('UPDATE inventory_items SET current_stock = 5 WHERE id = $1', [item3]);
    await refused('C5 goods already used block the cancel', 'INSUFFICIENT_STOCK', () => cancel(po3));
    report((await stock(item3)).cost_price === '120.00', 'C6 a refused cancel leaves the cost alone');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
