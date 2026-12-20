// backend/scripts/check-step5e.mjs
//
// Proves migration 1528 (enforce_invoice_state) against the REAL database as the application's DB
// user: the real services still work with the guard on, and every way of breaking an issued invoice
// by hand is refused. Everything runs inside ONE transaction that is always rolled back.
//
//   node scripts/check-step5e.mjs <businessId> <userId>
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step5e.mjs <businessId> <userId>');
  process.exit(2);
}

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { invoiceService } = await import('../app/services/invoiceService.js');
auditLogger.logAction = async () => {};

let passed = 0;
let failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};

async function main() {
  const client = await getClient();
  const savepoint = async (fn) => {
    await client.query('SAVEPOINT s');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT s'); }
  };
  let customerId;
  const today = new Date().toISOString().slice(0, 10);
  const create = (unitPrice, extra = {}) => invoiceService.createInvoice(
    { customer_id: customerId, invoice_date: today, apply_discounts: false, ...extra,
      line_items: [{ description: 'Step5e check item', quantity: 1, unit_price: unitPrice, tax_category_code: 'STANDARD_GOODS' }] },
    userId, businessId, client);
  const issue = (id) => invoiceService.issueInvoice(id, userId, businessId, client);
  const pay = (id, data) => invoiceService.recordPayment(id, data, userId, businessId, client);

  // the statement must be refused by the guard (or, for DELETE, by the privilege system)
  const expectGuard = async (name, sql, params, { allowPrivilege = false } = {}) => {
    await savepoint(async () => {
      try {
        await client.query(sql, params);
        report(false, name, 'the statement was accepted');
      } catch (e) {
        const guard = /INVOICE_STATE_VIOLATION/.test(e.message);
        const privilege = allowPrivilege && e.code === '42501';
        report(guard || privilege, name, guard ? e.message.replace(/^.*INVOICE_STATE_VIOLATION: /, '') : `${e.code}: ${e.message}`);
      }
    });
  };
  const expectAllowed = async (name, sql, params) => {
    await savepoint(async () => {
      try {
        await client.query(sql, params);
        report(true, name);
      } catch (e) {
        report(false, name, `${e.code}: ${e.message}`);
      }
    });
  };

  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;

    // S1. the real services still work with the guard on
    await savepoint(async () => {
      try {
        const inv = await create(4000);
        await issue(inv.id);
        await pay(inv.id, { amount: 1000, payment_method: 'cash' });
        const mid = (await client.query(`SELECT status, amount_paid::text AS paid FROM invoices WHERE id = $1`, [inv.id])).rows[0];
        await pay(inv.id, { amount: 3720, payment_method: 'mobile_money' });
        const end = (await client.query(`SELECT status, amount_paid::text AS paid FROM invoices WHERE id = $1`, [inv.id])).rows[0];
        report(mid.status === 'partially_paid' && end.status === 'paid' && end.paid === '4720.00',
          'S1 create, issue, partial payment and final payment all work with the guard on', `${mid.status} ${mid.paid} -> ${end.status} ${end.paid}`);
      } catch (e) {
        report(false, 'S1 create, issue, partial payment and final payment all work with the guard on', `${e.code || ''} ${e.message}`);
      }
    });

    // S2. breaking an issued, unpaid invoice by hand
    await savepoint(async () => {
      const inv = await create(4000);
      await issue(inv.id);
      const id = inv.id;
      await expectGuard('S2 an issued invoice cannot be set to paid by hand', `UPDATE invoices SET status = 'paid' WHERE id = $1`, [id]);
      await expectGuard('S2 an issued invoice cannot be set to cancelled without cancelled_at', `UPDATE invoices SET status = 'cancelled' WHERE id = $1`, [id]);
      await expectGuard('S2 an issued invoice cannot go back to draft', `UPDATE invoices SET status = 'draft' WHERE id = $1`, [id]);
      await expectGuard('S2 overdue is derived and cannot be stored on an issued invoice', `UPDATE invoices SET status = 'overdue' WHERE id = $1`, [id]);
      await expectGuard('S2 amount_paid cannot be set without a recorded payment', `UPDATE invoices SET amount_paid = 100 WHERE id = $1`, [id]);
      await expectGuard('S2 the total of an issued invoice is frozen', `UPDATE invoices SET total_amount = total_amount + 1 WHERE id = $1`, [id]);
      await expectGuard('S2 the discount of an issued invoice is frozen', `UPDATE invoices SET discount_amount = 1 WHERE id = $1`, [id]);
      await expectGuard('S2 issued_at cannot be cleared', `UPDATE invoices SET issued_at = NULL WHERE id = $1`, [id]);
      await expectGuard('S2 the invoice number is frozen', `UPDATE invoices SET invoice_number = 'INV-HACK' WHERE id = $1`, [id]);
      await expectGuard('S2 cancelled_at cannot be set on a live invoice', `UPDATE invoices SET cancelled_at = NOW() WHERE id = $1`, [id]);
      await expectGuard('S2 an issued invoice cannot be deleted', `DELETE FROM invoices WHERE id = $1`, [id], { allowPrivilege: true });
    });

    // S3. breaking a paid invoice by hand
    await savepoint(async () => {
      const inv = await create(4000);
      await issue(inv.id);
      await pay(inv.id, { amount: 4720, payment_method: 'cash' });
      await expectGuard('S3 a paid invoice cannot go back to sent', `UPDATE invoices SET status = 'sent' WHERE id = $1`, [inv.id]);
      await expectGuard('S3 amount_paid of a paid invoice cannot be reset to 0', `UPDATE invoices SET amount_paid = 0 WHERE id = $1`, [inv.id]);
    });

    // S4. what must stay free on an issued invoice (the refund trigger and normal edits)
    await savepoint(async () => {
      const inv = await create(4000);
      await issue(inv.id);
      await expectAllowed('S4 the refund columns can still be updated (what the refund trigger does)',
        `UPDATE invoices SET refunded_amount = 10, refund_status = 'PARTIAL', updated_at = NOW() WHERE id = $1`, [inv.id]);
      await expectAllowed('S4 notes, terms and due date can still be edited',
        `UPDATE invoices SET notes = 'edited', terms = 'edited', due_date = due_date + interval '1 day' WHERE id = $1`, [inv.id]);
    });

    // S5. rows that were never issued are not governed (drafts and legacy invoices)
    await savepoint(async () => {
      const inv = await create(4000);
      await expectAllowed('S5 an invoice that was never issued is not governed (status can still be edited)',
        `UPDATE invoices SET status = 'paid', amount_paid = total_amount WHERE id = $1`, [inv.id]);
    });
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

try {
  await requestContext.run({ businessId, userId }, main);
} catch (e) {
  failed++;
  console.error('ABORTED:', e.message);
}
console.log(`\n${passed} passed, ${failed} failed. Nothing was saved.`);
process.exit(failed ? 1 : 0);
