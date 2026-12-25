// backend/scripts/check-stepP1.mjs
//   node scripts/check-stepP1.mjs <businessId> <userId>
// Real services, real database, one transaction that is always rolled back.
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-stepP1.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { PurchaseOrderService } = await import('../app/services/purchaseOrderService.js');
const { VendorPaymentService } = await import('../app/services/vendorPaymentService.js');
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
    const wallets = (await client.query(
      `SELECT w.id, ca.account_code FROM money_wallets w JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active ORDER BY w.name`, [businessId])).rows;
    const cash = wallets.find((w) => w.account_code === '1110');
    const bank = wallets.find((w) => w.account_code === '1120');
    const mobile = wallets.find((w) => w.account_code === '1130');
    if (!supplier || !cash || !bank || !mobile) throw new Error('Needs a supplier and cash, bank and mobile money wallets');

    const order = (lines) => PurchaseOrderService.createPurchaseOrder(businessId,
      { supplier_id: supplier.id, order_date: new Date(Date.now() - 864e5 * 2).toISOString().slice(0, 10), items: lines },
      userId, client);
    const line = (o = {}) => ({ item_name: 'StepP1 item', quantity: 3, unit_cost: 333.33, total_cost: 999.99, ...o });
    const received = async () => {
      const po = await order([line()]);
      await client.query(`UPDATE purchase_orders SET status = 'received' WHERE id = $1`, [po.id]);
      return po;
    };
    const pay = (po, data) => PurchaseOrderService.payPurchaseOrder(businessId, po.id, data, userId, client);
    const counts = async () => JSON.stringify(await one(
      `SELECT (SELECT count(*) FROM vendor_payments WHERE business_id = $1) AS payments,
              (SELECT count(*) FROM journal_entries WHERE business_id = $1) AS entries,
              (SELECT count(*) FROM journal_entry_lines WHERE business_id = $1) AS lines`, [businessId]));
    const balance = async (w) => Number((await one('SELECT current_balance FROM money_wallets WHERE id = $1', [w.id])).current_balance);
    const refused = async (name, code, fn) => {
      const before = await counts();
      try { await fn(); report(false, name, 'it was accepted'); }
      catch (e) {
        const same = before === await counts();
        report(e.code === code && same, name, `${e.code || e.message}${same ? '' : ' / ROWS LEFT BEHIND'}`);
      }
    };

    const a = await order([line()]);
    const b = await order([line()]);
    const num = (p) => Number(p.po_number.split('-').pop());
    report(num(b) === num(a) + 1, 'T1 PO numbers follow on', `${a.po_number}, ${b.po_number}`);
    report(a.total_amount === '999.99', 'T2 the total is computed from the lines', a.total_amount);
    await refused('T3 a wrong line total is refused', 'PO_LINE_TOTAL_MISMATCH', () => order([line({ total_cost: 5 })]));

    const po = await received();
    const before = await balance(bank);
    const first = await pay(po, { amount: 400, payment_method: 'bank', wallet_id: bank.id, idempotency_key: 'p1-key' });
    const rows = (await client.query(
      `SELECT a.account_code, l.line_type, l.amount, l.wallet_id FROM journal_entry_lines l
         JOIN chart_of_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY l.line_type DESC`,
      [first.journal_entry.id])).rows;
    report(rows.length === 2 && rows.some((r) => r.account_code === '2100' && r.line_type === 'debit')
      && rows.some((r) => r.account_code === '1120' && r.line_type === 'credit' && r.wallet_id === bank.id),
      'P1 bank payment posts Dr 2100 / Cr 1120 on the chosen wallet');
    report((before - await balance(bank)).toFixed(2) === '400.00', 'P1 the wallet falls by the payment');
    report(first.order_update.payment_status === 'partial', 'P1 the order is partly paid');

    const count = await counts();
    const replay = await pay(po, { amount: 400, payment_method: 'bank', wallet_id: bank.id, idempotency_key: 'p1-key' });
    report(replay.idempotent_replay && count === await counts(), 'P2 a retry records nothing new');

    await refused('P3 a mobile wallet on a bank payment leaves nothing behind', 'WALLET_METHOD_MISMATCH',
      () => pay(po, { amount: 10, payment_method: 'bank', wallet_id: mobile.id }));
    await refused('P4 accounts_payable is not a payment', 'PO_METHOD_NOT_A_PAYMENT',
      () => pay(po, { amount: 10, payment_method: 'accounts_payable' }));
    await refused('P5 overpayment', 'PO_OVERPAYMENT',
      () => pay(po, { amount: 600, payment_method: 'bank', wallet_id: bank.id }));
    await refused('P6 future date', 'PAYMENT_DATE_IN_FUTURE',
      () => pay(po, { amount: 10, payment_method: 'bank', wallet_id: bank.id, payment_date: new Date(Date.now() + 864e5 * 3) }));
    await refused('P7 wrong supplier', 'PO_SUPPLIER_MISMATCH', () => VendorPaymentService.createPayment(
      { purchase_order_id: po.id, supplier_id: userId, amount: 10, payment_method: 'bank', wallet_id: bank.id },
      businessId, userId, client));
    await refused('P8 an order not yet received', 'PO_NOT_RECEIVED',
      () => pay(a, { amount: 10, payment_method: 'bank', wallet_id: bank.id }));

    const viaRoute = await VendorPaymentService.createPayment(
      { purchase_order_id: po.id, supplier_id: supplier.id, amount: 599.99, payment_method: 'bank', wallet_id: bank.id },
      businessId, userId, client);
    const state = await one('SELECT paid_amount, payment_status FROM purchase_orders WHERE id = $1', [po.id]);
    report(Boolean(viaRoute.journal_entry_id) && state.payment_status === 'paid' && state.paid_amount === '999.99',
      'P9 the vendor-payments path now posts accounting and settles the order');
    report(viaRoute.payment_number !== first.vendor_payment.payment_number, 'P10 payment numbers differ',
      `${first.vendor_payment.payment_number}, ${viaRoute.payment_number}`);

    const last = await received();
    await client.query(
      `INSERT INTO accounting_periods (business_id, period_name, period_type, start_date, end_date, status)
       VALUES ($1, 'STEPP1-CHECK closed', 'MONTHLY', date_trunc('month', CURRENT_DATE)::date,
               (date_trunc('month', CURRENT_DATE) + interval '1 month' - interval '1 day')::date, 'CLOSED')`, [businessId]);
    await refused('P11 a closed period leaves nothing behind', 'PERIOD_LOCKED',
      () => pay(last, { amount: 10, payment_method: 'bank', wallet_id: bank.id, payment_date: new Date() }));
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
