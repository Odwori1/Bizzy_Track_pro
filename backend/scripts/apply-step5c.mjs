// backend/scripts/apply-step5c.mjs
//
// Applies Step 5c (cancel an invoice). It changes ONE file, in ONE place:
//   app/services/invoiceService.js   the cancelInvoice method, just before getInvoiceById
//
// Safety: needs Step 5b applied first; the anchor must be found exactly once or NOTHING is
// written; a backup is saved as invoiceService.js.bak-step5c; the result is syntax-checked and the
// original is restored if the check fails. It refuses to run twice.
//
//   node scripts/apply-step5c.mjs --dry    show what would change, write nothing
//   node scripts/apply-step5c.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const file = path.resolve(here, '../app/services/invoiceService.js');

const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const once = (text, needle, label) => {
  const first = text.indexOf(needle);
  if (first === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, first + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return first;
};

const blocks = fs.readFileSync(path.join(here, 'step5c-blocks.js'), 'utf8');
const s = blocks.indexOf('/*<<<REGION1>>>*/');
const e = blocks.indexOf('/*<<<END>>>*/');
if (s === -1 || e === -1 || s > e) fail('step5c-blocks.js markers are missing or out of order');
const region = blocks.slice(s + '/*<<<REGION1>>>*/'.length, e).replace(/^\n/, '').trimEnd();

const original = fs.readFileSync(file, 'utf8');
if (!original.includes('STEP5B-APPLIED')) fail('Step 5b has not been applied to invoiceService.js yet');
if (original.includes('STEP5C-APPLIED')) fail('invoiceService.js already contains Step 5c');

const anchor = '  async getInvoiceById(id, businessId, client = null) {';
const at = once(original, anchor, 'getInvoiceById signature');
const next = original.slice(0, at) + region + '\n\n' + original.slice(at);

if (dry) {
  console.log(`invoiceService.js: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-step5c';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 5c applied. Backup: invoiceService.js.bak-step5c');
