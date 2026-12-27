//   node scripts/apply-stepS1.mjs --dry    check every anchor, write nothing
//   node scripts/apply-stepS1.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const block = fs.readFileSync(path.join(here, 'stepS1-blocks.js'), 'utf8')
  .split('/*<<<STOCK>>>*/\n')[1].split('/*<<<END>>>*/')[0];

const service = path.resolve(here, '../app/services/invoiceService.js');
const page = path.resolve(here, '../../frontend/src/app/dashboard/management/invoices/[id]/page.tsx');
let code = fs.readFileSync(service, 'utf8');
let screen = fs.readFileSync(page, 'utf8');
if (code.includes('STEPS1-APPLIED')) fail('Step S1 is already applied');

const before = (anchor, text) => {
  if (code.split(anchor).length !== 2) fail(`anchor not found exactly once: ${anchor.trim().slice(0, 60)}`);
  code = code.replace(anchor, () => text + anchor);
};
before('export const invoiceService = {', block);
before('      await client.query(\n        `UPDATE invoices\n            SET issued_at = NOW(),',
  '      await postInvoiceStock(client, invoice, userId);\n\n');
before("      await client.query(\n        `UPDATE invoices\n            SET status = 'cancelled',",
  '      await reverseInvoiceStock(client, invoice, userId);\n\n');

// the button that set "paid" without recording money
const button = /\n[ \t]*\{\(invoice\.status === 'sent' \|\| invoice\.status === 'partial'\) && \(\s*<Button\s+onClick=\{\(\) => handleStatusUpdate\('paid'\)\}[\s\S]*?<\/Button>\s*\)\}/;
if (!button.test(screen)) fail('the "Mark as Fully Paid" button was not found');
screen = screen.replace(button, '');

if (dry) { console.log('Dry run OK. Nothing written.'); process.exit(0); }
fs.copyFileSync(service, service + '.bak-stepS1');
fs.writeFileSync(service, code);
try { execFileSync(process.execPath, ['--check', service], { stdio: 'pipe' }); }
catch (err) { fs.copyFileSync(service + '.bak-stepS1', service); fail(err.stderr.toString()); }
fs.writeFileSync(page, screen);
console.log('Step S1 applied: invoiceService.js and the invoice page.');
