// backend/scripts/apply-stepP1.mjs
//   node scripts/apply-stepP1.mjs --dry    check every anchor, write nothing
//   node scripts/apply-stepP1.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const app = path.resolve(here, '../app');
const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };

const blocks = fs.readFileSync(path.join(here, 'stepP1-blocks.js'), 'utf8');
const marks = [...blocks.matchAll(/\/\*<<<([A-Z_]+)>>>\*\//g)];
const region = {};
for (let i = 0; i < marks.length - 1; i++) {
  region[marks[i][1]] = blocks.slice(marks[i].index + marks[i][0].length, marks[i + 1].index).replace(/^\n/, '').trimEnd() + '\n\n';
}

const once = (text, needle, label) => {
  const at = text.indexOf(needle);
  if (at === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, at + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return at;
};
const files = {}, next = {};
const load = (f) => { files[f] = fs.readFileSync(path.join(app, f), 'utf8'); next[f] = files[f]; return f; };
const replace = (f, oldText, newText) => {
  const at = once(next[f], oldText, `${f}: ${oldText.trim().slice(0, 50)}`);
  next[f] = next[f].slice(0, at) + newText + next[f].slice(at + oldText.length);
};
const replaceRange = (f, start, end, newText) => {
  const a = once(next[f], start, `${f}: start`);
  const b = once(next[f], end, `${f}: end`);
  if (!(a < b)) fail(`${f}: anchors out of order`);
  next[f] = next[f].slice(0, a) + newText + next[f].slice(b);
};

const svc = load('services/purchaseOrderService.js');
if (files[svc].includes('STEPP1-APPLIED')) fail('Step P1 is already applied');
const wallet = fs.readFileSync(path.join(app, 'services/walletService.js'), 'utf8');
if (!wallet.includes('resolvePaymentWallet')) fail('walletService.js has no resolvePaymentWallet (Step 5b)');

const inventoryImport = "import { InventoryAccountingService } from './inventoryAccountingService.js';\n";
replace(svc, inventoryImport, inventoryImport + "import { WalletService } from './walletService.js';\n");
replace(svc, 'export class PurchaseOrderService {', region.HELPERS + 'export class PurchaseOrderService {');
replaceRange(svc, '  /**\n   * Generate unique PO number', '  /**\n   * Get all purchase orders', region.CREATE);
replaceRange(svc, '  /**\n   * Pay purchase order (full or partial', '  /**\n   * Get purchase order payments', region.PAY);

const vsvc = load('services/vendorPaymentService.js');
const logImport = "import { log } from '../utils/logger.js';\n";
replace(vsvc, logImport, logImport + "import { PurchaseOrderService } from './purchaseOrderService.js';\n");
replaceRange(vsvc, '  /**\n   * Create a new vendor payment', '  /**\n   * Get payment by ID', region.VENDOR);

const vctl = load('controllers/vendorPaymentController.js');
replace(vctl, '        reference_number,\n        notes\n      } = req.body;',
  '        reference_number,\n        notes,\n        wallet_id,\n        idempotency_key\n      } = req.body;');
replace(vctl, '        reference_number,\n        notes\n      }, businessId, userId);',
  '        reference_number,\n        notes,\n        wallet_id,\n        idempotency_key\n      }, businessId, userId);');
const named = (label) => `      log.error('${label}', error);\n`;
const mapped = '      if (error.status && error.code) {\n        return res.status(error.status).json({ success: false, error: error.message, code: error.code });\n      }\n';
replace(vctl, named('Create vendor payment controller error:'), named('Create vendor payment controller error:') + mapped);

const pctl = load('controllers/purchaseOrderController.js');
for (const label of ['Purchase order creation controller error', 'Purchase order payment controller error']) {
  replace(pctl, named(label), named(label) + mapped);
}

const vroute = load('routes/vendorPaymentRoutes.js');
replace(vroute, "import express from 'express';\n",
  "import express from 'express';\nimport { requirePermission } from '../middleware/permissions.js';\n");
replace(vroute, "router.post('/', VendorPaymentController.createPayment);",
  "router.post('/', requirePermission('purchase_orders:pay'), VendorPaymentController.createPayment);");

const troute = load('routes/purchaseTaxRoutes.js');
replace(troute, "router.post('/calculate/:purchaseOrderId', PurchaseTaxController.calculateInputTax);",
  "// Disabled until purchase VAT is designed (hardcoded rates, repeat calls duplicate tax rows)\n" +
  "router.post('/calculate/:purchaseOrderId', (req, res) => res.status(409).json({\n" +
  "  success: false, code: 'PURCHASE_TAX_DISABLED', error: 'Purchase tax calculation is not available yet'\n}));");

const schema = load('schemas/purchaseOrderSchemas.js');
replace(schema, '  reference_number: Joi.string().max(100).optional(),\n',
  "  reference_number: Joi.string().max(100).optional().allow(''),\n  idempotency_key: Joi.string().max(100).optional(),\n");

if (dry) {
  for (const f of Object.keys(files)) console.log(`${f}: ${files[f].split('\n').length} -> ${next[f].split('\n').length} lines`);
  console.log('Dry run OK: every anchor found exactly once. Nothing written.');
  process.exit(0);
}

const written = [];
try {
  for (const f of Object.keys(files)) {
    const full = path.join(app, f);
    fs.copyFileSync(full, full + '.bak-stepP1');
    written.push(full);
    fs.writeFileSync(full, next[f]);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  }
} catch (err) {
  for (const full of written) fs.copyFileSync(full + '.bak-stepP1', full);
  fail(`failed, all files restored: ${err.stderr?.toString() || err.message}`);
}
console.log(`Step P1 applied to ${written.length} files. Backups end in .bak-stepP1`);
