// backend/scripts/apply-step4a.mjs
//
// Applies Step 4a to three existing files. It changes ONLY:
//   services/invoiceService.js     the tax helper block and createInvoice (everything else untouched)
//   schemas/invoiceSchemas.js      adds promo_code + apply_discounts to the create schema
//   controllers/invoiceController.js  stops reading pre_approved from the client; maps named errors
//
// Safety: every anchor must be found exactly once or NOTHING is written. Backups are
// saved as <file>.bak-step4a. Each result is syntax-checked; on failure all files are restored.
//
//   node scripts/apply-step4a.mjs --dry    show what would change, write nothing
//   node scripts/apply-step4a.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const app = path.resolve(here, '../app');
const files = {
  service: path.join(app, 'services/invoiceService.js'),
  schema: path.join(app, 'schemas/invoiceSchemas.js'),
  controller: path.join(app, 'controllers/invoiceController.js')
};

const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const once = (text, needle, label) => {
  const first = text.indexOf(needle);
  if (first === -1) fail(`anchor not found: ${label}`);
  if (text.indexOf(needle, first + needle.length) !== -1) fail(`anchor is not unique: ${label}`);
  return first;
};

// ---- blocks
const blocksText = fs.readFileSync(path.join(here, 'step4a-blocks.js'), 'utf8');
const r1 = blocksText.indexOf('/*<<<REGION1>>>*/');
const r2 = blocksText.indexOf('/*<<<REGION2>>>*/');
const rEnd = blocksText.indexOf('/*<<<END>>>*/');
if (r1 === -1 || r2 === -1 || rEnd === -1 || !(r1 < r2 && r2 < rEnd)) fail('step4a-blocks.js markers are missing or out of order');
const region1 = blocksText.slice(r1 + '/*<<<REGION1>>>*/'.length, r2).replace(/^\n/, '');
const region2 = blocksText.slice(r2 + '/*<<<REGION2>>>*/'.length, rEnd).replace(/^\n/, '');

// ---- read originals
const orig = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]));
if (orig.service.includes('STEP4A-APPLIED')) fail('invoiceService.js already contains Step 4a');

// ---- 1. invoiceService.js
let svc = orig.service;
{
  const start = once(svc, '// ================ PRODUCTION-READY TAX CALCULATION MODULE ================', 'tax module banner');
  const end = once(svc, 'export const invoiceService = {', 'export const invoiceService');
  if (!(start < end)) fail('service anchors out of order (region 1)');
  svc = svc.slice(0, start) + region1.trimEnd() + '\n\n' + svc.slice(end);
}
{
  const start = once(svc, '  async createInvoice(invoiceData, userId, businessId) {', 'createInvoice signature');
  const end = once(svc, '  async getInvoiceById(id, businessId, client = null) {', 'getInvoiceById signature');
  if (!(start < end)) fail('service anchors out of order (region 2)');
  svc = svc.slice(0, start) + region2.trimEnd() + '\n\n' + svc.slice(end);
}

// ---- 2. invoiceSchemas.js
let schema = orig.schema;
{
  const anchor = "  discount_amount: Joi.number().min(0).optional().default(0),\n";
  const at = once(schema, anchor, 'schema discount_amount line');
  const insert =
`  // Step 4a: these used to be stripped by the schema, so promo codes never reached the service.
  // pre_approved is deliberately NOT accepted from clients.
  promo_code: Joi.string().trim().max(50).optional(),
  apply_discounts: Joi.boolean().optional(),
`;
  schema = schema.slice(0, at + anchor.length) + insert + schema.slice(at + anchor.length);
}

// ---- 3. invoiceController.js
let ctl = orig.controller;
{
  const a = 'pre_approved: req.body.pre_approved || false,';
  const at = once(ctl, a, 'controller pre_approved line');
  ctl = ctl.slice(0, at) + 'pre_approved: false, // never accepted from the client (Step 4a)' + ctl.slice(at + a.length);
}
{
  const a = '// ✅ ENHANCED: Provide specific error messages for tax calculation failures';
  const at = once(ctl, a, 'controller error-mapping comment');
  const snippet =
`// Step 4a: named errors (InvoiceError, tax errors) carry their own status and code
      if (error.status && error.code) {
        return res.status(error.status).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }

      `;
  ctl = ctl.slice(0, at) + snippet + ctl.slice(at);
}

const next = { service: svc, schema, controller: ctl };
if (dry) {
  for (const k of Object.keys(files)) {
    console.log(`${path.relative(app, files[k])}: ${orig[k].split('\n').length} -> ${next[k].split('\n').length} lines`);
  }
  console.log('Dry run OK: every anchor found exactly once. Nothing written.');
  process.exit(0);
}

// ---- write with backups, check syntax, restore on failure
for (const k of Object.keys(files)) {
  const bak = files[k] + '.bak-step4a';
  if (!fs.existsSync(bak)) fs.copyFileSync(files[k], bak);
}
const restore = () => {
  for (const k of Object.keys(files)) fs.copyFileSync(files[k] + '.bak-step4a', files[k]);
};
try {
  for (const k of Object.keys(files)) fs.writeFileSync(files[k], next[k]);
  for (const k of Object.keys(files)) execFileSync(process.execPath, ['--check', files[k]], { stdio: 'pipe' });
} catch (e) {
  restore();
  fail(`syntax check failed, originals restored: ${e.stderr?.toString() || e.message}`);
}
console.log('Step 4a applied. Backups: *.bak-step4a');
for (const k of Object.keys(files)) console.log(' -', path.relative(app, files[k]));
