// backend/scripts/apply-step5-0b.mjs
//
// Step 5-0b: fixes a wrong column name in scripts/check-step4b.mjs (a test script, no app code).
// The allocation-line check used l.line_item_id; the real column is invoice_line_item_id.
//
// Safety: the anchor must be found exactly once or NOTHING is written; a backup is saved as
// check-step4b.mjs.bak-step5-0b; the result is syntax-checked and the original is restored
// if the check fails. It refuses to run twice.
//
//   node scripts/apply-step5-0b.mjs --dry    show what would change, write nothing
//   node scripts/apply-step5-0b.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const file = path.resolve(here, 'check-step4b.mjs');

const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const once = (text, needle, label) => {
  const first = text.indexOf(needle);
  if (first === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, first + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return first;
};

const blocks = fs.readFileSync(path.join(here, 'step5-0b-blocks.js'), 'utf8');
const m1 = blocks.indexOf('/*<<<REGION1>>>*/');
const m2 = blocks.indexOf('/*<<<END>>>*/');
if (m1 === -1 || m2 === -1 || m1 > m2) fail('step5-0b-blocks.js markers are missing or out of order');
const region = blocks.slice(m1 + '/*<<<REGION1>>>*/'.length, m2).trim();

const original = fs.readFileSync(file, 'utf8');
if (original.includes('l.invoice_line_item_id')) fail('check-step4b.mjs already contains the Step 5-0b fix');

const OLD = 'WHERE i.id = l.line_item_id';
const at = once(original, OLD, 'allocation-line column reference');
const next = original.slice(0, at) + region + original.slice(at + OLD.length);

if (dry) {
  console.log(`check-step4b.mjs: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-step5-0b';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 5-0b applied. Backup: check-step4b.mjs.bak-step5-0b');
