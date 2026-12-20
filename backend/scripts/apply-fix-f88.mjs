// backend/scripts/apply-fix-f88.mjs
//
// Fixes F-88: PurchaseOrderService.createPaymentJournalEntry takes a pool connection with
// getClient() and never releases it (no finally block), leaking one connection per PO payment.
// It changes ONE file, ONE place: app/services/purchaseOrderService.js
//
// Safety: the anchor must be found exactly once or NOTHING is written; a backup is saved as
// purchaseOrderService.js.bak-f88; the result is syntax-checked and the original is restored
// if the check fails. It refuses to run twice.
//
//   node scripts/apply-fix-f88.mjs --dry    show what would change, write nothing
//   node scripts/apply-fix-f88.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const file = path.resolve(here, '../app/services/purchaseOrderService.js');

const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const once = (text, needle, label) => {
  const first = text.indexOf(needle);
  if (first === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, first + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return first;
};

const blocks = fs.readFileSync(path.join(here, 'fix-f88-blocks.js'), 'utf8');
const s = blocks.indexOf('/*<<<REGION1>>>*/');
const e = blocks.indexOf('/*<<<END>>>*/');
if (s === -1 || e === -1 || s > e) fail('fix-f88-blocks.js markers are missing or out of order');
const replacement = blocks.slice(s + '/*<<<REGION1>>>*/'.length, e).replace(/^\n/, '').replace(/\n$/, '');

const original = fs.readFileSync(file, 'utf8');
if (original.includes('F88-APPLIED')) fail('purchaseOrderService.js already contains the F-88 fix');

const OLD = [
  '      return journalEntry;',
  '    } catch (error) {',
  '      throw error;',
  '    }',
  '  }',
  '',
  '  /**',
  '   * Get purchase order payments'
].join('\n');
const at = once(original, OLD, 'end of createPaymentJournalEntry');
const next = original.slice(0, at) + '      // F88-APPLIED: release the connection taken at the top of this function\n' + replacement + original.slice(at + OLD.length);

if (dry) {
  console.log(`purchaseOrderService.js: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-f88';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('F-88 fix applied. Backup: purchaseOrderService.js.bak-f88');
