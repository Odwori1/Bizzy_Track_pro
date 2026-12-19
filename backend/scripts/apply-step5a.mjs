// backend/scripts/apply-step5a.mjs
//
// Applies Step 5a (issue an invoice). It changes ONE file, in THREE places:
//   app/services/invoiceService.js
//     1. two imports (AccountingService, DiscountAccountingService) after the UUIDService import
//     2. helper constants and functions just before "export const invoiceService = {"
//     3. the issueInvoice method just before getInvoiceById
//
// Safety: needs Step 4b applied first; every anchor must be found exactly once or NOTHING is
// written; a backup is saved as invoiceService.js.bak-step5a; the result is syntax-checked and
// the original is restored if the check fails. It refuses to run twice.
//
//   node scripts/apply-step5a.mjs --dry    show what would change, write nothing
//   node scripts/apply-step5a.mjs          apply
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

const blocks = fs.readFileSync(path.join(here, 'step5a-blocks.js'), 'utf8');
const mark = (name) => blocks.indexOf(`/*<<<${name}>>>*/`);
const m1 = mark('REGION1');
const m2 = mark('REGION2');
const m3 = mark('REGION3');
const m4 = mark('END');
if ([m1, m2, m3, m4].includes(-1) || !(m1 < m2 && m2 < m3 && m3 < m4)) {
  fail('step5a-blocks.js markers are missing or out of order');
}
const region1 = blocks.slice(m1 + '/*<<<REGION1>>>*/'.length, m2).trim();
const region2 = blocks.slice(m2 + '/*<<<REGION2>>>*/'.length, m3).trim();
const region3 = blocks.slice(m3 + '/*<<<REGION3>>>*/'.length, m4).replace(/^\n/, '').trimEnd();

const original = fs.readFileSync(file, 'utf8');
if (!original.includes('STEP4B-APPLIED')) fail('Step 4b has not been applied to invoiceService.js yet');
if (original.includes('STEP5A-APPLIED')) fail('invoiceService.js already contains Step 5a');
if (/^import\s+\{[^}]*AccountingService[^}]*\}/m.test(original)) {
  fail('invoiceService.js already imports AccountingService or DiscountAccountingService at the top');
}

const IMPORT_ANCHOR = "import { UUIDService } from './uuidService.js';";
const EXPORT_ANCHOR = 'export const invoiceService = {';
const METHOD_ANCHOR = '  async getInvoiceById(id, businessId, client = null) {';
const a1 = once(original, IMPORT_ANCHOR, 'UUIDService import');
const a2 = once(original, EXPORT_ANCHOR, 'invoiceService object');
const a3 = once(original, METHOD_ANCHOR, 'getInvoiceById signature');
if (!(a1 < a2 && a2 < a3)) fail('anchors out of order');

// apply from the end of the file to the start so earlier positions stay valid
let next = original.slice(0, a3) + region3 + '\n\n' + original.slice(a3);
next = next.slice(0, a2) + region2 + '\n\n' + next.slice(a2);
const afterImport = a1 + IMPORT_ANCHOR.length;
next = next.slice(0, afterImport) + '\n' + region1 + next.slice(afterImport);

if (dry) {
  console.log(`invoiceService.js: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: every anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-step5a';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 5a applied. Backup: invoiceService.js.bak-step5a');
