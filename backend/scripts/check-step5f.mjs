//   node scripts/check-step5f.mjs <businessId> <userId>     always rolled back
import dotenv from 'dotenv';
dotenv.config();
const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) { console.error('Usage: node scripts/check-step5f.mjs <businessId> <userId>'); process.exit(2); }

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { invoiceService } = await import('../app/services/invoiceService.js');
auditLogger.logAction = async () => {};

let passed = 0, failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`);
};

async function main() {
  const client = await getClient();
  const one = async (sql, params) => (await client.query(sql, params)).rows[0];
  try {
    await client.query('BEGIN');
    const customer = await one('SELECT id FROM customers WHERE business_id = $1 LIMIT 1', [businessId]);
    const staff = (await one(
      `INSERT INTO users (business_id, email, full_name, password_hash, role)
       VALUES ($1, $2, 'Step5f staff', 'not-a-login', 'staff') RETURNING id`,
      [businessId, `step5f-${Date.now()}@example.test`])).id;

    const create = async (requester) => {
      const made = await invoiceService.createInvoice({
        customer_id: customer.id, promo_code: 'STEP5-BIG30',
        line_items: [{ description: 'Step5f line', quantity: 1, unit_price: 10000, tax_category_code: 'STANDARD_GOODS' }]
      }, requester, businessId, client);
      return one(
        `SELECT i.id, i.approval_id, a.metadata FROM invoices i JOIN discount_approvals a ON a.id = i.approval_id
          WHERE i.id = $1`, [made.id]);
    };
    const state = (id) => one(
      `SELECT i.discount_amount, i.total_amount, a.status FROM invoices i
         JOIN discount_approvals a ON a.id = i.approval_id WHERE i.id = $1`, [id]);
    const approve = (inv, who) => invoiceService.approveInvoiceDiscount(inv.approval_id, who, businessId, 'ok', client);
    const reject = (inv) => invoiceService.rejectInvoiceDiscount(inv.approval_id, userId, businessId, 'no', client);
    const issue = (inv) => invoiceService.issueInvoice(inv.id, userId, businessId, client);
    const refused = async (name, code, fn) => {
      try { await fn(); report(false, name, 'it was accepted'); }
      catch (e) { report(e.code === code, name, e.code || e.message); }
    };

    const own = await create(staff);
    report(own.metadata?.promo_code === 'STEP5-BIG30', 'F1 the approval remembers the promo code');
    await refused('F2 issue waits for the decision', 'DISCOUNT_APPROVAL_PENDING', () => issue(own));
    await refused('F3 staff cannot approve their own request', 'SELF_APPROVAL_NOT_ALLOWED', () => approve(own, staff));
    await approve(own, userId);
    let s = await state(own.id);
    report(s.status === 'approved' && s.discount_amount === '3000.00' && s.total_amount === '8800.00',
      'F4 approval applies the discount', `${s.status} ${s.discount_amount} ${s.total_amount}`);
    await refused('F5 approving twice', 'APPROVAL_NOT_PENDING', () => approve(own, userId));
    const issued = await issue(own);
    const line = await one(
      `SELECT l.amount FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 AND a.account_code = '4113' AND l.line_type = 'debit'`, [issued.issue_entry.id]);
    report(line?.amount === '3000.00', 'F6 issue posts the discount to 4113', line?.amount);

    const mine = await create(userId);
    await client.query('UPDATE discount_approvals SET metadata = NULL WHERE id = $1', [mine.approval_id]);
    await approve(mine, userId);
    report((await state(mine.id)).discount_amount === '3000.00', 'F7 owner self-approval, older request without metadata');

    const no = await create(userId);
    await reject(no);
    s = await state(no.id);
    report(s.status === 'rejected' && s.total_amount === '11800.00', 'F8 rejection leaves full price', s.total_amount);
    await refused('F9 a rejected request cannot be approved', 'APPROVAL_NOT_PENDING', () => approve(no, userId));
    await issue(no);
    report(true, 'F10 the rejected invoice issues at full price');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
try { await requestContext.run({ businessId, userId }, main); }
catch (e) { failed++; console.error('ABORTED:', e.message); }
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
