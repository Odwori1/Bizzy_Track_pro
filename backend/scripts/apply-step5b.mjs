// backend/scripts/apply-step5b.mjs
//
// Applies Step 5b (record a payment against an invoice). THREE files:
//   app/services/walletService.js      export WALLET_TYPE_ACCOUNT_MAP; add PAYMENT_METHOD_ACCOUNTS,
//                                      WalletError and WalletService.resolvePaymentWallet
//   app/services/invoiceService.js     rewrite recordPayment (the early-payment branch goes with it)
//   app/controllers/invoiceController.js   named errors return their own status and code
//
// Safety: needs Step 5a applied first; every anchor in every file must be found exactly once or
// NOTHING is written; backups are saved as <file>.bak-step5b; each result is syntax-checked and
// ALL files are restored if any check fails. It refuses to run twice.
//
//   node scripts/apply-step5b.mjs --dry    show what would change, write nothing
//   node scripts/apply-step5b.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const app = path.resolve(here, '../app');

const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const once = (text, needle, label) => {
  const first = text.indexOf(needle);
  if (first === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, first + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return first;
};

// ---- read the named regions of the blocks file
const blocks = fs.readFileSync(path.join(here, 'step5b-blocks.js'), 'utf8');
const regions = {};
const markers = [...blocks.matchAll(/\/\*<<<([A-Z_]+)>>>\*\//g)];
for (let i = 0; i < markers.length - 1; i++) {
  const name = markers[i][1];
  regions[name] = blocks.slice(markers[i].index + markers[i][0].length, markers[i + 1].index);
}
for (const name of ['WALLET_CONST', 'WALLET_METHOD', 'INVOICE_IMPORT', 'INVOICE_PAYMENT', 'CONTROLLER_MAP']) {
  if (!regions[name]) fail(`step5b-blocks.js is missing region ${name}`);
}
const trimLines = (s) => s.replace(/^\n/, '').trimEnd();

// ---- small text operations (each anchor must match exactly once in the CURRENT text)
const replace = (text, label, oldText, newText) => {
  const at = once(text, oldText, label);
  return text.slice(0, at) + newText + text.slice(at + oldText.length);
};
const insertBefore = (text, label, anchor, newText) => {
  const at = once(text, anchor, label);
  return text.slice(0, at) + newText + text.slice(at);
};
const insertAfter = (text, label, anchor, newText) => {
  const at = once(text, anchor, label) + anchor.length;
  return text.slice(0, at) + newText + text.slice(at);
};
const replaceRange = (text, label, startAnchor, endAnchor, newText) => {
  const a = once(text, startAnchor, `${label} (start)`);
  const b = once(text, endAnchor, `${label} (end)`);
  if (!(a < b)) fail(`${label}: anchors out of order`);
  return text.slice(0, a) + newText + text.slice(b);
};

const files = {
  wallet: path.join(app, 'services/walletService.js'),
  invoice: path.join(app, 'services/invoiceService.js'),
  controller: path.join(app, 'controllers/invoiceController.js')
};
const original = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]));

if (!original.invoice.includes('STEP5A-APPLIED')) fail('Step 5a has not been applied to invoiceService.js yet');
if (original.invoice.includes('STEP5B-APPLIED') || original.wallet.includes('STEP5B-APPLIED')) {
  fail('Step 5b is already applied');
}

const next = { ...original };

// walletService.js
next.wallet = replace(next.wallet, 'WALLET_TYPE_ACCOUNT_MAP declaration',
  'const WALLET_TYPE_ACCOUNT_MAP = {', 'export const WALLET_TYPE_ACCOUNT_MAP = {');
next.wallet = insertBefore(next.wallet, 'WalletService class',
  'export class WalletService {', trimLines(regions.WALLET_CONST) + '\n\n');
next.wallet = insertAfter(next.wallet, 'WalletService class opening',
  'export class WalletService {', '\n' + trimLines(regions.WALLET_METHOD) + '\n');

// invoiceService.js
next.invoice = replace(next.invoice, 'EarlyPaymentService import',
  "import { EarlyPaymentService } from './earlyPaymentService.js';", regions.INVOICE_IMPORT.trim());
next.invoice = replaceRange(next.invoice, 'recordPayment method',
  '  async recordPayment(invoiceId, paymentData, userId, businessId) {',
  '  async updateInvoiceStatus(invoiceId, status, userId, businessId) {',
  trimLines(regions.INVOICE_PAYMENT) + '\n\n');
if (next.invoice.includes('EarlyPaymentService')) {
  fail('invoiceService.js still refers to EarlyPaymentService after the rewrite; stopping so nothing half-works');
}

// invoiceController.js
next.controller = replace(next.controller, 'recordPayment error mapping',
  [
    "      if (error.message.includes('not found')) {",
    '        statusCode = 404;',
    "      } else if (error.message.includes('amount') || error.message.includes('payment method')) {"
  ].join('\n'),
  trimLines(regions.CONTROLLER_MAP));

if (dry) {
  for (const k of Object.keys(files)) {
    console.log(`${path.basename(files[k])}: ${original[k].split('\n').length} -> ${next[k].split('\n').length} lines`);
  }
  console.log('Dry run OK: every anchor found exactly once in every file. Nothing written.');
  process.exit(0);
}

// ---- write all, syntax-check all, restore all on any failure
const written = [];
try {
  for (const k of Object.keys(files)) {
    const bak = files[k] + '.bak-step5b';
    if (!fs.existsSync(bak)) fs.copyFileSync(files[k], bak);
    written.push(k);
    fs.writeFileSync(files[k], next[k]);
    execFileSync(process.execPath, ['--check', files[k]], { stdio: 'pipe' });
  }
} catch (err) {
  for (const k of written) fs.copyFileSync(files[k] + '.bak-step5b', files[k]);
  fail(`syntax check failed, all files restored: ${err.stderr?.toString() || err.message}`);
}
console.log('Step 5b applied. Backups: walletService.js.bak-step5b, invoiceService.js.bak-step5b, invoiceController.js.bak-step5b');
