// backend/scripts/apply-step5-0.mjs
//
// Applies the Step 5-0 test-coverage patch. It changes ONE file (a test script, no app code):
//   scripts/check-step4b.mjs
//     1. the "does this business have discount rules" query now reads the tables the discount
//        engine really uses (it used to read discount_rules, which does not exist)
//     2. adds a valid-promo test and an approval-path probe before the finally block of main()
//
// Safety: every anchor must be found exactly once or NOTHING is written; a backup is saved as
// check-step4b.mjs.bak-step5-0; the result is syntax-checked and the original is restored if
// the check fails. It refuses to run twice.
//
//   node scripts/apply-step5-0.mjs --dry    show what would change, write nothing
//   node scripts/apply-step5-0.mjs          apply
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

const blocks = fs.readFileSync(path.join(here, 'step5-0-blocks.js'), 'utf8');
const m1 = blocks.indexOf('/*<<<REGION1>>>*/');
const m2 = blocks.indexOf('/*<<<REGION2>>>*/');
const m3 = blocks.indexOf('/*<<<END>>>*/');
if (m1 === -1 || m2 === -1 || m3 === -1 || !(m1 < m2 && m2 < m3)) fail('step5-0-blocks.js markers are missing or out of order');
const region1 = blocks.slice(m1 + '/*<<<REGION1>>>*/'.length, m2).trim();
const region2 = blocks.slice(m2 + '/*<<<REGION2>>>*/'.length, m3).replace(/^\n/, '').trimEnd();

const original = fs.readFileSync(file, 'utf8');
if (original.includes('STEP5-0-APPLIED')) fail('check-step4b.mjs already contains the Step 5-0 patch');
if (original.includes('\r\n')) fail(`check-step4b.mjs has Windows line endings; convert it first: sed -i 's/\\r$//' backend/scripts/check-step4b.mjs`);

// region 1: the statement that counts discount rules
const OLD1 = 'rules = Number((await client.query(`SELECT count(*) FROM discount_rules WHERE business_id = $1 AND is_active = true`, [businessId])).rows[0].count);';
const a1 = once(original, OLD1, 'discount_rules count statement');

// region 2: insert the new tests just before the "} finally {" of main()
const rollbackLine = "await client.query('ROLLBACK').catch(() => {});";
const a2 = once(original, rollbackLine, 'main() finally block');
const finIdx = original.lastIndexOf('} finally {', a2);
if (finIdx === -1 || original.slice(finIdx + '} finally {'.length, a2).trim() !== '') {
  fail('unexpected text between "} finally {" and the rollback line');
}
const insertAt = original.lastIndexOf('\n', finIdx) + 1;
if (!(a1 < insertAt)) fail('anchors out of order');

// apply the later change first so the earlier index stays valid
let next = original.slice(0, insertAt) + region2 + '\n' + original.slice(insertAt);
next = next.slice(0, a1) + region1 + next.slice(a1 + OLD1.length);

if (dry) {
  console.log(`check-step4b.mjs: ${original.split('\n').length} -> ${next.split('\n').length} lines`);
  console.log('Dry run OK: every anchor found exactly once. Nothing written.');
  process.exit(0);
}

const bak = file + '.bak-step5-0';
if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
try {
  fs.writeFileSync(file, next);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
} catch (err) {
  fs.copyFileSync(bak, file);
  fail(`syntax check failed, original restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 5-0 patch applied. Backup: check-step4b.mjs.bak-step5-0');
