//   node scripts/check-invoice-gate.mjs <businessId> <userId>
// Real HTTP calls to the running API. It COMMITS rows: use the test business.
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-invoice-gate.mjs <businessId> <userId>'); process.exit(2); }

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
    const customer = await one('SELECT id FROM customers WHERE business_id = $1 LIMIT 1', [businessId]);
    const bank = await one(
      `SELECT w.id FROM money_wallets w JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active AND ca.account_code = '1120' ORDER BY w.name LIMIT 1`, [businessId]);
    const token = jwt.sign({ userId, businessId, email: who.email, role: who.role, timezone: who.timezone },
      process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = async (method, path, body) => {
      const res = await fetch(BASE + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body ? JSON.stringify(body) : undefined
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, ...json };
    };
    const expect = (name, r, ok) => report(ok, name, `${r.status} ${r.code || r.error || r.message || ''}`);

    const probe = await call('POST', '/invoices/00000000-0000-0000-0000-000000000000/issue', {});
    if (probe.code !== 'INVOICE_NOT_FOUND') {
      throw new Error(`Restart the API first: it answered ${probe.status} ${probe.error || probe.code || ''}`);
    }

    const create = async (extra = {}) => {
      const r = await call('POST', '/invoices', {
        customer_id: customer.id, apply_discounts: false, notes: 'STEP5 gate', ...extra,
        line_items: [{ description: 'Gate line', quantity: 1, unit_price: 10000, tax_category_code: 'STANDARD_GOODS' }]
      });
      expect('create invoice', r, r.status === 201);
      return r.data.id;
    };
    const owed = async (id) => (await one(
      `SELECT COALESCE(SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END), 0)::float AS net
         FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
         JOIN chart_of_accounts a ON a.id = l.account_id AND a.account_code = '1200'
        WHERE e.business_id = $1 AND e.reference_id::text IN (
              SELECT $2::text UNION SELECT id::text FROM invoice_payments WHERE invoice_id = $2::uuid)`,
      [businessId, id])).net;

    const a = await create();
    let r = await call('POST', `/invoices/${a}/issue`, {});
    expect('issue', r, r.status === 200);
    r = await call('POST', `/invoices/${a}/issue`, {});
    expect('issuing twice is refused', r, r.code === 'INVOICE_ALREADY_ISSUED');
    r = await call('PATCH', `/invoices/${a}/status`, { status: 'paid' });
    expect('status cannot be set to paid', r, r.status === 400 && r.code === 'INVALID_STATUS_CHANGE');
    const payment = { amount: 5000, payment_method: 'bank_transfer', wallet_id: bank.id, idempotency_key: `gate-${a}` };
    r = await call('POST', `/invoices/${a}/payment`, payment);
    expect('part payment into a chosen wallet', r, r.success === true);
    r = await call('POST', `/invoices/${a}/payment`, payment);
    const count = await one('SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1', [a]);
    expect('a retry is not paid twice', r, r.success === true && count.n === 1);
    r = await call('POST', `/invoices/${a}/payment`, { amount: 99999, payment_method: 'bank_transfer', wallet_id: bank.id });
    expect('overpayment is refused', r, r.code === 'INVOICE_OVERPAYMENT');
    r = await call('POST', `/invoices/${a}/cancel`, { reason: 'gate' });
    expect('a part-paid invoice cannot be cancelled', r, r.code === 'INVOICE_HAS_PAYMENTS');
    r = await call('POST', `/invoices/${a}/payment`, { amount: 6800, payment_method: 'bank_transfer', wallet_id: bank.id });
    expect('pay the rest', r, r.success === true);
    report(await owed(a) === 0, 'paid invoice: account 1200 nets to zero', await owed(a));

    const b = await create();
    r = await call('PATCH', `/invoices/${b}/status`, { status: 'sent' });
    expect('the old "sent" call now issues', r, r.status === 200 && await owed(b) === 11800);
    r = await call('POST', `/invoices/${b}/cancel`, { reason: 'gate' });
    expect('cancel an issued invoice', r, r.status === 200);
    report(await owed(b) === 0, 'cancelled invoice: account 1200 nets to zero', await owed(b));

    const c = await create({ apply_discounts: true, promo_code: 'STEP5-BIG30' });
    r = await call('POST', `/invoices/${c}/issue`, {});
    expect('a pending discount blocks issue', r, r.code === 'DISCOUNT_APPROVAL_PENDING');
    const { approval_id } = await one('SELECT approval_id FROM invoices WHERE id = $1', [c]);
    r = await call('POST', `/discounts/approvals/${approval_id}/approve`, { approverId: userId });
    expect('approve the discount', r, r.status === 200);
    r = await call('POST', `/invoices/${c}/issue`, {});
    expect('issue with the discount', r, r.status === 200 && await owed(c) === 8800);
    r = await call('POST', `/invoices/${c}/cancel`, {});
    expect('cancel it', r, r.status === 200 && await owed(c) === 0);
  } finally {
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Test rows were kept in this business.`);
process.exit(failed ? 1 : 0);
