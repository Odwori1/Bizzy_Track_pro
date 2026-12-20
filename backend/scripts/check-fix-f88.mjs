// backend/scripts/check-fix-f88.mjs
// Static check for F-88: createPaymentJournalEntry must release every connection it takes.
//   node scripts/check-fix-f88.mjs
import fs from 'node:fs';
import path from 'node:path';

const file = path.resolve(import.meta.dirname, '../app/services/purchaseOrderService.js');
const text = fs.readFileSync(file, 'utf8');
const start = text.indexOf('static async createPaymentJournalEntry(');
if (start === -1) { console.error('ABORTED: createPaymentJournalEntry not found'); process.exit(2); }
const next = text.indexOf('static async ', start + 10);
const body = text.slice(start, next === -1 ? text.length : next);

const takes = (body.match(/await getClient\(\)/g) || []).length;
const releases = (body.match(/client\.release\(\)/g) || []).length;
const inFinally = /finally\s*\{\s*client\.release\(\)\s*;?\s*\}/.test(body);

let failed = 0;
const report = (ok, name, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};
report(takes === 1, 'createPaymentJournalEntry takes exactly one connection', `${takes}`);
report(releases === takes, 'it releases every connection it takes', `${releases} release(s) for ${takes} connection(s)`);
report(inFinally, 'the release is inside a finally block (so errors cannot skip it)');
console.log(`\n${failed ? failed + ' failed' : 'all passed'}.`);
process.exit(failed ? 1 : 0);
