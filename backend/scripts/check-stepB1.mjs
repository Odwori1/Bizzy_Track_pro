//   node scripts/check-stepB1.mjs <businessId> <userId>     reads only; the API must be running
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-stepB1.mjs <businessId> <userId>'); process.exit(2); }

const token = jwt.sign({ userId, businessId, role: 'owner' }, process.env.JWT_SECRET, { expiresIn: '5m' });
let passed = 0, failed = 0;
const lists = [['/wallets', true], ['/suppliers', true], ['/inventory/items', true], ['/products', false], ['/departments', false]];

for (const [url, mustHaveRows] of lists) {
  const res = await fetch(`http://localhost:${process.env.PORT || 8002}/api${url}?is_active=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json().catch(() => ({}));
  const rows = Array.isArray(body.data) ? body.data : Object.values(body.data || {}).find(Array.isArray);
  const ok = res.status === 200 && Array.isArray(rows) && (!mustHaveRows || rows.length > 0)
    && rows.every((r) => r.is_active === true);
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${url} returns active rows only  -> ${res.status}, ${rows?.length ?? 'no'} rows`);
}
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
