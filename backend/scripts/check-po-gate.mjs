//   node scripts/check-po-gate.mjs <businessId> <userId>
// Real HTTP calls to the running API. It COMMITS rows in the business given: use the test business.
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-po-gate.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const BASE = `http://localhost:${process.env.PORT || 8002}/api`;

let passed = 0, failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`);
};

async function main() {
  const client = await getClient();
  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  try {
    const who = await one(
      `SELECT u.email, u.role, b.timezone FROM users u JOIN businesses b ON b.id = u.business_id
        WHERE u.id = $1 AND b.id = $2`, [userId, businessId]);
    const supplier = await one('SELECT id FROM suppliers WHERE business_id = $1 LIMIT 1', [businessId]);
    const bank = await one(
      `SELECT w.id FROM money_wallets w JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active AND ca.account_code = '1120' ORDER BY w.name LIMIT 1`, [businessId]);
    let item = await one(`SELECT id FROM inventory_items WHERE business_id = $1 AND sku = 'STEPP3-GATE'`, [businessId]);
    item = item || await one(
      `INSERT INTO inventory_items (business_id, name, sku, cost_price, selling_price, current_stock)
       VALUES ($1, 'PO gate item', 'STEPP3-GATE', 100, 150, 0) RETURNING id`, [businessId]);

    const token = jwt.sign({ userId, businessId, email: who.email, role: who.role, timezone: who.timezone },
      process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = async (method, path, body, auth = true) => {
      const res = await fetch(BASE + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, ...json };
    };
    const expect = (name, r, status, extra = true) =>
      report(r.status === status && extra, name, `${r.status} ${r.code || r.error || r.message || ''}`);

    const newOrder = async () => {
      const r = await call('POST', '/purchase-orders', {
        supplier_id: supplier.id, order_date: new Date(Date.now() - 864e5).toISOString().slice(0, 10),
        notes: 'STEPP3 gate',
        items: [{ inventory_item_id: item.id, item_name: 'PO gate item', quantity: 10, unit_cost: 100, total_cost: 1000 }]
      });
      expect('create order', r, 201);
      await call('POST', `/purchase-orders/${r.data.id}/approve`, {}).then((a) => expect('approve', a, 200));
      return r.data;
    };

    expect('no token is refused', await call('GET', '/purchase-orders', null, false), 401);
    const probe = await call('POST', '/purchase-orders/00000000-0000-0000-0000-000000000000/cancel', {});
    if (probe.code !== 'PO_NOT_FOUND') throw new Error('The API on this port is running old code. Restart it.');

    const po = await newOrder();
    const got = await call('GET', `/purchase-orders/${po.id}`);
    const half = await call('POST', `/purchase-orders/${po.id}/receive`,
      { items: [{ item_id: got.data.items[0].id, quantity: 4 }] });
    expect('partial receive', half, 200, half.data?.status === 'partially_received');
    const rest = await call('POST', `/purchase-orders/${po.id}/receive`, {});
    expect('receive the rest', rest, 200, rest.data?.status === 'received');

    const payment = { amount: 300, payment_method: 'bank', wallet_id: bank.id, idempotency_key: `gate-${po.id}` };
    expect('pay part', await call('POST', `/purchase-orders/${po.id}/pay`, payment), 200);
    const again = await call('POST', `/purchase-orders/${po.id}/pay`, payment);
    expect('a retry is not paid twice', again, 200, again.data?.idempotent_replay === true);
    const over = await call('POST', `/purchase-orders/${po.id}/pay`,
      { amount: 5000, payment_method: 'bank', wallet_id: bank.id });
    expect('overpayment is refused', over, 422, over.code === 'PO_OVERPAYMENT');
    const second = await call('POST', '/vendor-payments', {
      purchase_order_id: po.id, supplier_id: supplier.id, amount: 700, payment_method: 'bank', wallet_id: bank.id
    });
    expect('vendor-payments route pays the rest', second, second.status === 200 ? 200 : 201, second.success === true);
    const paid = await call('POST', `/purchase-orders/${po.id}/cancel`, { reason: 'gate' });
    expect('a paid order cannot be cancelled', paid, 409, paid.code === 'PO_HAS_PAYMENTS');

    const po2 = await newOrder();
    await call('POST', `/purchase-orders/${po2.id}/receive`, {}).then((r) => expect('receive all', r, 200));
    const gone = await call('POST', `/purchase-orders/${po2.id}/cancel`, { reason: 'gate' });
    expect('cancel received order', gone, 200, gone.data?.status === 'cancelled');

    expect('AP aging loads', await call('GET', '/purchase-orders/reports/ap-aging'), 200);
    expect('purchase tax stays off', await call('POST', `/purchase-tax/calculate/${po.id}`, {}), 409);

    // Books: every order created here must leave nothing owing on account 2100
    for (const [label, id] of [['paid order', po.id], ['cancelled order', po2.id]]) {
      const net = await one(
        `SELECT COALESCE(SUM(CASE WHEN l.line_type = 'credit' THEN l.amount ELSE -l.amount END), 0)::text AS net,
                COUNT(*) AS n
           FROM journal_entries e
           JOIN journal_entry_lines l ON l.journal_entry_id = e.id
           JOIN chart_of_accounts a ON a.id = l.account_id AND a.account_code = '2100'
          WHERE e.business_id = $1 AND e.reference_id::text IN (
                SELECT id::text FROM purchase_order_receipts WHERE purchase_order_id = $2
                UNION SELECT id::text FROM vendor_payments WHERE purchase_order_id = $2
                UNION SELECT $2::text)`, [businessId, id]);
      report(Number(net.net) === 0 && Number(net.n) > 0, `${label}: account 2100 nets to zero`, `net ${net.net}`);
    }
  } finally {
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Test rows were kept in this business.`);
process.exit(failed ? 1 : 0);
