//   node scripts/check-stepU1.mjs <businessId> <userId>     reads only; the API must be running
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-stepU1.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { recordPaymentSchema } = await import('../app/schemas/invoiceSchemas.js');

let passed = 0, failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`);
};

async function main() {
  const page = fs.readFileSync(path.resolve(import.meta.dirname,
    '../../frontend/src/app/dashboard/management/invoices/[id]/page.tsx'), 'utf8');
  const select = page.slice(page.indexOf('value={paymentMethod}'));
  const values = [...select.slice(0, select.indexOf('</select>')).matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  const bad = values.filter((v) => recordPaymentSchema.validate({ amount: 1, payment_method: v }).error);
  report(values.length === 6 && bad.length === 0, 'every payment method on the screen is accepted', bad.join(', '));

  const client = await getClient();
  try {
    const who = (await client.query('SELECT email, role FROM users WHERE id = $1 AND business_id = $2', [userId, businessId])).rows[0];
    const paid = (await client.query(
      `SELECT invoice_id, count(*)::int AS n FROM invoice_payments
        WHERE business_id = $1 AND status = 'recorded' GROUP BY invoice_id ORDER BY max(created_at) DESC LIMIT 1`,
      [businessId])).rows[0];
    const token = jwt.sign({ userId, businessId, email: who.email, role: who.role }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const get = async (p) => {
      const res = await fetch(`http://localhost:${process.env.PORT || 8002}/api${p}`, { headers: { Authorization: `Bearer ${token}` } });
      return res.json();
    };
    const invoice = await get(`/invoices/consolidated/${paid.invoice_id}`);
    report(invoice.data?.payments?.length === paid.n, 'the invoice screen lists its payments',
      `${invoice.data?.payments?.length} of ${paid.n}`);
    report(Boolean(invoice.data?.customer_first_name || invoice.data?.customer_last_name), 'and shows the customer');
    const wallets = await get('/wallets?is_active=true');
    report(Array.isArray(wallets.data) && wallets.data.some((w) => w.wallet_type), 'wallets load for the dropdown');
  } finally {
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
