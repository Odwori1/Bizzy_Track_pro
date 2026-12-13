// backend/scripts/apply-step4b.mjs
//
// Applies Step 4b. It changes ONE file, ONE function:
//   app/services/invoiceService.js   createInvoice (discounts move into the same transaction)
//
// Safety: needs Step 4a applied first; every anchor must be found exactly once or NOTHING is
// written; a backup is saved as invoiceService.js.bak-step4b; the result is syntax-checked and
// the original is restored if the check fails.
//
//   node scripts/apply-step4b.mjs --dry    show what would change, write nothing
//   node scripts/apply-step4b.mjs          apply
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

const blocks = fs.readFileSync(path.join(here, 'step4b-blocks.js'), 'utf8');
const s = blocks.indexOf('/*<<<REGION2>>>*/');
const e = blocks.indexOf('/*<<<END>>>*/');
if (s === -1 || e === -1 || s > e) fail('step4b-blocks.js markers are missing or out of order');
const region = blocks.slice(s + '/*<<<REGION2>>>*/'.length, e).replace(/^\n/, '').trimEnd();

const original = fs.readFileSync(file, 'utf8');
if (!original.includes('STEP4A-APPLIED')) fail('Step 4a has not been applied to invoiceService.js yet');
if (original.includes('STEP4B-APPLIED')) fail('invoiceService.js already contains Step 4b');

const start = once(original, '  async createInvoice(invoiceData, userId, businessId, sharedClient = null) {', 'createInvoice signature (Step 4a version)');
const end = once(original, '  async getInvoiceById(id, businessId, client = null) {', 'getInvoiceById signature');
if (!(start < end)) fail('anchors out of order');

const next = original.slice(0, start) + region + '\n\n' + original.slice(end);

if (dry) {
  console.log(`invoiceService.js: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: every anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-step4b';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 4b applied. Backup: invoiceService.js.bak-step4b');
