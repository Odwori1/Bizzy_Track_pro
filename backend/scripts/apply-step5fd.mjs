//   node scripts/apply-step5fd.mjs --dry    check every anchor, write nothing
//   node scripts/apply-step5fd.mjs          apply
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const app = path.resolve(here, '../app');
const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };

const blocks = fs.readFileSync(path.join(here, 'step5fd-blocks.js'), 'utf8');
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
const before = (f, anchor, text) => { const at = once(f, anchor); next[f] = next[f].slice(0, at) + text + next[f].slice(at); };
const replace = (f, oldText, newText) => { once(f, oldText); next[f] = next[f].replace(oldText, () => newText); };
const after = (f, anchor, text) => replace(f, anchor, anchor + text);

const svc = load('services/invoiceService.js');
if (files[svc].includes('STEP5FD-APPLIED')) fail('Step 5fd is already applied');
before(svc, '  async updateInvoiceStatus(', region.SERVICE);
const from = once(svc, '  async updateInvoiceStatus(');
const to = once(svc, '  async formatInvoiceForDisplay(');
next[svc] = next[svc].slice(0, from) + region.STATUS + next[svc].slice(to);
// keep the promo code on the approval, so approving can apply the same discount
after(svc, '            approvalId = result.approval_id;\n',
  '            if (hasPromo) {\n' +
  '              await client.query(\n' +
  "                `UPDATE discount_approvals SET metadata = jsonb_build_object('promo_code', $1::text) WHERE id = $2`,\n" +
  '                [invoiceData.promo_code, approvalId]\n' +
  '              );\n' +
  '            }\n');

const ctl = load('controllers/invoiceController.js');
before(ctl, '/**\n * PRODUCTION-READY INVOICE CONTROLLER', region.HELPER);
before(ctl, '  async updateStatus(req, res, next) {', region.CONTROLLER);
const at = once(ctl, '  async updateStatus(req, res, next) {');
const catchAt = next[ctl].indexOf('    } catch (error) {\n', at);
if (catchAt === -1) fail('controller: updateStatus catch not found');
const insertAt = catchAt + '    } catch (error) {\n'.length;
next[ctl] = next[ctl].slice(0, insertAt) +
  '      if (error.status && error.code) return sendInvoiceError(res, error);\n' +
  "      if (error.message?.startsWith('INVOICE_STATE_VIOLATION')) return sendInvoiceError(res, error);\n" +
  next[ctl].slice(insertAt);

const route = load('routes/invoiceRoutes.js');
replace(route, "  '/:id/status',\n  requirePermission('invoice:update'),\n",
  "  '/:id/status',\n  requirePermission('invoice:update'),\n  requireAccountingSetup(),\n");
replace(route, "  requirePermission('invoice:update'), // Changed from invoice:payment:record to invoice:update\n",
  "  requirePermission('invoice:update'),\n  requireAccountingSetup(),\n");
before(route, 'export default router;',
  "router.post('/:id/issue', requirePermission('invoice:update'), requireAccountingSetup(), invoiceController.issue);\n" +
  "router.post('/:id/cancel', requirePermission('invoice:update'), requireAccountingSetup(),\n" +
  '  validateRequest(cancelInvoiceSchema), invoiceController.cancel);\n\n');
replace(route, '  recordPaymentSchema\n} from', '  recordPaymentSchema,\n  cancelInvoiceSchema\n} from');

const schema = load('schemas/invoiceSchemas.js');
replace(schema, "  payment_date: Joi.date().iso().default(() => new Date().toISOString()),\n  notes: Joi.string().allow('').optional()\n",
  "  payment_date: Joi.date().iso().default(() => new Date().toISOString()),\n" +
  '  wallet_id: Joi.string().uuid().optional(),\n' +
  '  idempotency_key: Joi.string().max(100).optional(),\n' +
  "  reference: Joi.string().max(100).allow('').optional(),\n" +
  "  notes: Joi.string().allow('').optional()\n");
next[schema] += "\nexport const cancelInvoiceSchema = Joi.object({\n  reason: Joi.string().max(300).allow('').optional()\n});\n";

const imp = "import { log } from '../utils/logger.js';\n";
const dctl = load('controllers/discountController.js');
after(dctl, imp, "import { invoiceService } from '../services/invoiceService.js';\n");
for (const [word, method] of [['APPROVE', 'approveInvoiceDiscount'], ['REJECT', 'rejectInvoiceDiscount']]) {
  const call = `            const result = await DiscountRuleEngine.processApproval(\n                id,\n                '${word}',\n                approverId${word === 'REJECT' ? ',\n                reason' : ''}\n            );\n`;
  const note = word === 'REJECT' ? 'reason' : 'req.body.reason';
  replace(dctl, call,
    `            const result = await invoiceService.isInvoiceApproval(id, businessId)\n` +
    `                ? await invoiceService.${method}(id, approverId, businessId, ${note})\n` +
    `                : await DiscountRuleEngine.processApproval(id, '${word}', approverId${word === 'REJECT' ? ', reason' : ''});\n`);
  const label = `            log.error('Error ${word === 'APPROVE' ? 'approving' : 'rejecting'} discount:', error);\n`;
  after(dctl, label,
    '            if (error.status && error.code) {\n' +
    '                return res.status(error.status).json({ success: false, message: error.message, code: error.code });\n' +
    '            }\n');
}

const actl = load('controllers/discountApprovalController.js');
after(actl, imp, "import { invoiceService } from '../services/invoiceService.js';\n");
const oldCall = '      const updatedApproval = await DiscountApprovalService.updateApprovalStatus(\n        businessId,\n        id,\n        updateData,\n        userId\n      );\n';
replace(actl, oldCall,
  '      let updatedApproval;\n' +
  '      if (await invoiceService.isInvoiceApproval(id, businessId)) {\n' +
  "        const decide = updateData.status === 'approved' ? 'approveInvoiceDiscount' : 'rejectInvoiceDiscount';\n" +
  '        updatedApproval = await invoiceService[decide](id, userId, businessId, updateData.approval_notes);\n' +
  '      } else {\n' +
  '        updatedApproval = await DiscountApprovalService.updateApprovalStatus(businessId, id, updateData, userId);\n' +
  '      }\n');
after(actl, "      log.error('Discount approval status update controller error', error);\n",
  '      if (error.status && error.code) {\n' +
  '        return res.status(error.status).json({ success: false, message: error.message, code: error.code });\n' +
  '      }\n');

const droute = load('routes/discountRoutes.js');
after(droute, "import { authenticate } from '../middleware/auth.js';\n",
  "import { requirePermission } from '../middleware/permissions.js';\n");
for (const action of ['approve', 'reject']) {
  replace(droute, `    '/approvals/:id/${action}',\n`, `    '/approvals/:id/${action}',\n    requirePermission('discount:approve'),\n`);
}

if (dry) {
  for (const f of Object.keys(files)) console.log(`${f}: ${files[f].split('\n').length} -> ${next[f].split('\n').length} lines`);
  console.log('Dry run OK. Nothing written.');
  process.exit(0);
}
const written = [];
try {
  for (const f of Object.keys(files)) {
    const full = path.join(app, f);
    fs.copyFileSync(full, full + '.bak-step5fd');
    written.push(full);
    fs.writeFileSync(full, next[f]);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  }
} catch (err) {
  for (const full of written) fs.copyFileSync(full + '.bak-step5fd', full);
  fail(`failed, all files restored: ${err.stderr?.toString() || err.message}`);
}
console.log(`Step 5fd applied to ${written.length} files.`);
