//   node scripts/apply-stepP2.mjs --dry    check every anchor, write nothing
//   node scripts/apply-stepP2.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const app = path.resolve(here, '../app');
const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };

const blocks = fs.readFileSync(path.join(here, 'stepP2-blocks.js'), 'utf8');
const marks = [...blocks.matchAll(/\/\*<<<([A-Z_]+)>>>\*\//g)];
const region = {};
for (let i = 0; i < marks.length - 1; i++) {
  region[marks[i][1]] = blocks.slice(marks[i].index + marks[i][0].length, marks[i + 1].index).replace(/^\n/, '').trimEnd() + '\n\n';
}

const files = {}, next = {};
const load = (f) => { files[f] = fs.readFileSync(path.join(app, f), 'utf8'); next[f] = files[f]; return f; };
const once = (f, needle) => {
  const at = next[f].indexOf(needle);
  if (at === -1) fail(`${f}: anchor not found: ${needle.trim().slice(0, 60)}`);
  if (next[f].indexOf(needle, at + needle.length) !== -1) fail(`${f}: anchor not unique: ${needle.trim().slice(0, 60)}`);
  return at;
};
const replace = (f, oldText, newText) => {
  const at = once(f, oldText);
  next[f] = next[f].slice(0, at) + newText + next[f].slice(at + oldText.length);
};

const svc = load('services/purchaseOrderService.js');
if (!files[svc].includes('STEPP1-APPLIED')) fail('Apply Step P1 first');
if (files[svc].includes('STEPP2-APPLIED')) fail('Step P2 is already applied');

replace(svc, 'export class PurchaseOrderService {', region.HELPERS + 'export class PurchaseOrderService {');
const from = next[svc].lastIndexOf('  /**', once(svc, '  static async receivePurchaseOrder('));
const to = once(svc, '  /**\n   * Pay a received purchase order');
next[svc] = next[svc].slice(0, from) + region.RECEIVE + next[svc].slice(to);

// Paying a partly received order is limited to the value received
replace(svc, "      if (order.status !== 'received') {", "      if (!['received', 'partially_received'].includes(order.status)) {");
replace(svc, '      if (amountCents > totalCents - paidCents) {',
  "      const payableCents = order.status === 'received' ? totalCents\n" +
  '        : (await lockItems(client, businessId, orderId))\n' +
  '          .reduce((sum, i) => sum + receivedCents(i, i.received_quantity), 0);\n' +
  '      if (amountCents > payableCents - paidCents) {');
replace(svc, 'fromCents(totalCents - paidCents)', 'fromCents(payableCents - paidCents)');

const at = once(svc, '  static async getApAgingReport(');
let aging = next[svc].slice(at).replaceAll('po.total_amount', 'po.payable')
  .replace("po.status = 'received'", "po.status IN ('received', 'partially_received')");
const source = 'FROM purchase_orders po\n';
if (!aging.includes(source)) fail('AP aging query not found');
aging = aging.replace(source, `FROM (
           SELECT o.*, CASE WHEN o.status = 'partially_received' THEN
             (SELECT COALESCE(SUM(CASE WHEN i.received_quantity >= i.quantity THEN i.total_cost
                                       ELSE i.received_quantity * i.unit_cost END), 0)
                FROM purchase_order_items i WHERE i.purchase_order_id = o.id)
             ELSE o.total_amount END AS payable
           FROM purchase_orders o) po
`);
next[svc] = next[svc].slice(0, at) + aging;

const ctl = load('controllers/purchaseOrderController.js');
replace(ctl, 'receivePurchaseOrder(businessId, id, userId);', 'receivePurchaseOrder(businessId, id, userId, req.body);');
const logLine = "      log.error('Purchase order receive controller error', error);\n";
replace(ctl, logLine, logLine +
  '      if (error.status && error.code) {\n        return res.status(error.status).json({ success: false, error: error.message, code: error.code });\n      }\n');
replace(ctl, '  async payPurchaseOrder(req, res, next) {', region.CONTROLLER + '  async payPurchaseOrder(req, res, next) {');

const route = load('routes/purchaseOrderRoutes.js');
replace(route, '  receivePurchaseOrderSchema,\n', '  receivePurchaseOrderSchema,\n  cancelPurchaseOrderSchema,\n');
replace(route, "router.post(\n  '/:id/pay',",
  "router.post(\n  '/:id/cancel',\n  requirePermission('purchase_orders:approve'),\n" +
  '  validateRequest(cancelPurchaseOrderSchema),\n  purchaseOrderController.cancelPurchaseOrder\n);\n\n' +
  "router.post(\n  '/:id/pay',");

const schema = load('schemas/purchaseOrderSchemas.js');
const a = once(schema, 'export const receivePurchaseOrderSchema');
const b = once(schema, 'export const payPurchaseOrderSchema');
next[schema] = next[schema].slice(0, a) + region.SCHEMA + next[schema].slice(b);
next[schema] = next[schema].replaceAll("'confirmed', 'received', 'cancelled'",
  "'confirmed', 'partially_received', 'received', 'cancelled'");

if (dry) {
  for (const f of Object.keys(files)) console.log(`${f}: ${files[f].split('\n').length} -> ${next[f].split('\n').length} lines`);
  console.log('Dry run OK. Nothing written.');
  process.exit(0);
}
const written = [];
try {
  for (const f of Object.keys(files)) {
    const full = path.join(app, f);
    fs.copyFileSync(full, full + '.bak-stepP2');
    written.push(full);
    fs.writeFileSync(full, next[f]);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  }
} catch (err) {
  for (const full of written) fs.copyFileSync(full + '.bak-stepP2', full);
  fail(`failed, all files restored: ${err.stderr?.toString() || err.message}`);
}
console.log(`Step P2 applied to ${written.length} files.`);
