// backend/scripts/check-step5b.mjs
//
// Proves Step 5b (record a payment against an invoice) against the REAL database, the REAL
// invoiceService and WalletService, as the application's DB user. Everything runs inside ONE
// transaction that is always rolled back; the audit logger is off. Nothing is saved.
//
//   node scripts/check-step5b.mjs <businessId> <userId>
//
// The test business needs: a cash wallet on 1110, a mobile-money wallet on 1130, TWO active wallets on 1120
// (that is what makes the "ambiguous wallet" case real) and, optionally, a wallet with no GL account.
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step5b.mjs <businessId> <userId>');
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
const info = (msg) => console.log(`INFO  ${msg}`);

async function main() {
  const client = await getClient();
  const savepoint = async (fn) => {
    await client.query('SAVEPOINT s');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT s'); }
  };
  let customerId;
  const dayOffset = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const today = dayOffset(0);

  const create = (lines, extra = {}) => invoiceService.createInvoice(
    { customer_id: customerId, invoice_date: today, line_items: lines, ...extra }, userId, businessId, client);
  const issue = (id) => invoiceService.issueInvoice(id, userId, businessId, client);
  const pay = (id, data) => invoiceService.recordPayment(id, data, userId, businessId, client);
  const man = (o) => ({ description: 'Step5b check item', quantity: 1, unit_price: 1000, tax_category_code: 'STANDARD_GOODS', ...o });
  // an issued invoice; unit_price 4000 gives total 4,720 (4,000 + 720 VAT)
  const issued = async (unitPrice = 4000, extra = {}) => {
    const inv = await create([man({ unit_price: unitPrice })], { apply_discounts: false, ...extra });
    await issue(inv.id);
    return inv;
  };

  const invState = async (id) => (await client.query(
    `SELECT status, amount_paid::text AS paid, balance_due::text AS balance FROM invoices WHERE id = $1`, [id])).rows[0];
  const snapshot = async (id) => (await client.query(
    `SELECT i.status, i.issued_at IS NOT NULL AS issued, i.amount_paid::text AS paid,
            (SELECT count(*)::int FROM invoice_payments p WHERE p.invoice_id = i.id) AS payments
       FROM invoices i WHERE i.id = $1`, [id])).rows[0];
  const balance = async (walletId) => (await client.query(
    `SELECT current_balance::text AS b FROM money_wallets WHERE id = $1`, [walletId])).rows[0].b;
  const delta = (after, before) => (Number(after) - Number(before)).toFixed(2);
  const entryRows = async (type, refId) => (await client.query(
    `SELECT e.id AS entry_id, e.journal_date::text AS day, a.account_code, l.line_type, l.amount::text AS amount, l.wallet_id
       FROM journal_entries e
       JOIN journal_entry_lines l ON l.journal_entry_id = e.id
       JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE e.business_id = $1 AND e.reference_type = $2 AND e.reference_id::text = $3::text`,
    [businessId, type, refId])).rows;
  const shape = (rows) => rows.map((r) => `${r.line_type === 'debit' ? 'Dr' : 'Cr'} ${r.account_code} ${r.amount}`).sort().join(' | ');
  const want = (...parts) => [...parts].sort().join(' | ');

  // the call must be refused with this code and must leave the invoice exactly as it was
  const expectRefusal = async (name, code, id, fn) => {
    const before = await snapshot(id);
    try {
      await fn();
      report(false, name, 'it was accepted');
    } catch (e) {
      const after = await snapshot(id);
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      report(e.code === code && unchanged, name, `${e.code}${e.status ? ' / ' + e.status : ''}${unchanged ? '' : ' / STATE CHANGED'}`);
    }
  };

  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT id FROM customers WHERE business_id = $1 LIMIT 1`, [businessId]);
    if (cust.rows.length === 0) throw new Error('This business has no customers; pick one that has.');
    customerId = cust.rows[0].id;

    const wallets = (await client.query(
      `SELECT w.id, w.name, ca.account_code
         FROM money_wallets w LEFT JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active ORDER BY ca.account_code, w.name`, [businessId])).rows;
    const cash = wallets.find((w) => w.account_code === '1110');
    const banks = wallets.filter((w) => w.account_code === '1120');
    const mobile = wallets.find((w) => w.account_code === '1130');
    const noGl = wallets.find((w) => !w.account_code);
    if (!cash || !mobile || banks.length < 2) {
      throw new Error('This check needs a cash wallet (1110), a mobile-money wallet (1130) and two wallets on 1120.');
    }

    // P1. the worked example: an issued 4,720 invoice paid in full by bank transfer into a named wallet
    await savepoint(async () => {
      const inv = await issued(4000);
      const b0 = await balance(banks[0].id);
      const r = await pay(inv.id, { amount: 4720, payment_method: 'bank_transfer', wallet_id: banks[0].id, reference: 'STEP5B-REF' });
      const rows = await entryRows('invoice_payment', r.payment.id);
      report(shape(rows) === want('Dr 1120 4720.00', 'Cr 1200 4720.00'),
        'P1 bank payment of 4,720 posts Dr 1120 4,720 / Cr 1200 4,720', shape(rows));
      report(rows.some((x) => x.line_type === 'debit' && x.wallet_id === banks[0].id),
        'P1 the wallet line carries the chosen wallet_id');
      const s = await invState(inv.id);
      report(s.status === 'paid' && s.paid === '4720.00' && s.balance === '0.00', 'P1 invoice is paid, balance 0.00', JSON.stringify(s));
      report(delta(await balance(banks[0].id), b0) === '4720.00', 'P1 the wallet balance rises by the payment');
      const p = (await client.query(`SELECT status, journal_entry_id, wallet_id, reference FROM invoice_payments WHERE id = $1`, [r.payment.id])).rows[0];
      report(p.status === 'recorded' && p.journal_entry_id === rows[0].entry_id && p.reference === 'STEP5B-REF',
        'P1 the payment row is recorded, linked to its entry, with the reference kept');
    });

    // P2. partial payments with automatic wallet choice: cash, then mobile money
    await savepoint(async () => {
      const inv = await issued(4000);
      const c0 = await balance(cash.id);
      const r1 = await pay(inv.id, { amount: 1000, payment_method: 'cash' });
      const s1 = await invState(inv.id);
      report(s1.status === 'partially_paid' && s1.paid === '1000.00' && s1.balance === '3720.00',
        'P2 first payment (1,000 cash) makes it partially_paid', JSON.stringify(s1));
      report(shape(await entryRows('invoice_payment', r1.payment.id)) === want('Dr 1110 1000.00', 'Cr 1200 1000.00')
        && r1.payment.wallet_id === cash.id,
        'P2 cash with no wallet_id picks the only cash wallet and posts Dr 1110 / Cr 1200');
      report(delta(await balance(cash.id), c0) === '1000.00', 'P2 the cash wallet balance rises by 1,000');
      const r2 = await pay(inv.id, { amount: 3720, payment_method: 'mobile_money' });
      const s2 = await invState(inv.id);
      report(s2.status === 'paid' && s2.paid === '4720.00' && s2.balance === '0.00',
        'P2 second payment (3,720 mobile money) settles it', JSON.stringify(s2));
      report(shape(await entryRows('invoice_payment', r2.payment.id)) === want('Dr 1130 3720.00', 'Cr 1200 3720.00'),
        'P2 mobile money posts Dr 1130 / Cr 1200');
      const n = (await client.query(`SELECT count(*)::int AS n, SUM(amount)::text AS total FROM invoice_payments WHERE invoice_id = $1`, [inv.id])).rows[0];
      report(n.n === 2 && n.total === '4720.00', 'P2 two payment rows add up to the invoice total', JSON.stringify(n));
    });

    // P3. paying a draft issues it first
    await savepoint(async () => {
      const inv = await create([man({ unit_price: 4000 })], { apply_discounts: false });
      const r = await pay(inv.id, { amount: 100, payment_method: 'cash' });
      const s = await invState(inv.id);
      const issueRows = await entryRows('invoice_issue', inv.id);
      report(issueRows.length > 0 && s.status === 'partially_paid' && s.paid === '100.00' && s.balance === '4620.00',
        'P3 paying a draft issues it first (accrual entry exists) and records the payment', `${shape(issueRows)} / ${JSON.stringify(s)}`);
      report((await entryRows('invoice_payment', r.payment.id)).length === 2, 'P3 the payment entry exists too');
    });

    // P4-P10. refusals: each must leave the invoice exactly as it was
    await savepoint(async () => {
      const inv = await issued(4000);
      await expectRefusal('P4 overpayment (5,000 on 4,720) is refused', 'INVOICE_OVERPAYMENT', inv.id,
        () => pay(inv.id, { amount: 5000, payment_method: 'cash' }));
      await expectRefusal('P4 a bank payment with no wallet_id is ambiguous (two wallets on 1120)', 'AMBIGUOUS_WALLET', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'bank_transfer' }));
      await expectRefusal('P4 a cash payment into a bank wallet is refused', 'WALLET_METHOD_MISMATCH', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash', wallet_id: banks[0].id }));
      if (noGl) {
        await expectRefusal('P4 a wallet with no GL account is refused', 'WALLET_NOT_LINKED', inv.id,
          () => pay(inv.id, { amount: 100, payment_method: 'cash', wallet_id: noGl.id }));
      }
      await expectRefusal('P4 payment method "other" needs a wallet', 'WALLET_REQUIRED', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'other' }));
      await expectRefusal('P4 an unsupported payment method is refused', 'UNSUPPORTED_PAYMENT_METHOD', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'barter' }));
      await expectRefusal('P4 a future payment date is refused', 'PAYMENT_DATE_IN_FUTURE', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash', payment_date: '2999-01-01' }));
      await expectRefusal('P4 a payment dated before the invoice is refused', 'PAYMENT_DATE_BEFORE_INVOICE', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash', payment_date: '2000-01-01' }));
      await expectRefusal('P4 a zero amount is refused', 'INVALID_PAYMENT', inv.id,
        () => pay(inv.id, { amount: 0, payment_method: 'cash' }));
      const ok = await pay(inv.id, { amount: 100, payment_method: 'other', wallet_id: cash.id });
      report(shape(await entryRows('invoice_payment', ok.payment.id)) === want('Dr 1110 100.00', 'Cr 1200 100.00'),
        'P4 method "other" with an explicit cash wallet is accepted');
    });
    await savepoint(async () => {
      try {
        await pay(crypto.randomUUID(), { amount: 100, payment_method: 'cash' });
        report(false, 'P5 an unknown invoice is refused', 'it was accepted');
      } catch (e) {
        report(e.code === 'INVOICE_NOT_FOUND' && e.status === 404, 'P5 an unknown invoice is refused with 404', `${e.code} / ${e.status}`);
      }
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1`, [inv.id]);
      await expectRefusal('P5 a cancelled invoice cannot take a payment', 'INVOICE_CANCELLED', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash' }));
    });
    await savepoint(async () => {
      const inv = await create([man()], { apply_discounts: false });
      await client.query(`UPDATE invoices SET status = 'paid', amount_paid = total_amount WHERE id = $1`, [inv.id]);
      await expectRefusal('P5 a legacy paid invoice that was never issued is refused', 'INVALID_INVOICE_STATE', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash' }));
    });
    await savepoint(async () => {
      const inv = await issued(4000);
      await pay(inv.id, { amount: 4720, payment_method: 'cash' });
      await expectRefusal('P5 an already paid invoice has no balance', 'INVOICE_NO_BALANCE', inv.id,
        () => pay(inv.id, { amount: 1, payment_method: 'cash' }));
    });

    // P6. idempotent retry
    await savepoint(async () => {
      const inv = await issued(4000);
      const key = `step5b-${crypto.randomUUID()}`;
      const first = await pay(inv.id, { amount: 1000, payment_method: 'cash', idempotency_key: key });
      const again = await pay(inv.id, { amount: 1000, payment_method: 'cash', idempotency_key: key });
      const n = (await client.query(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`, [inv.id])).rows[0].n;
      const s = await invState(inv.id);
      report(first.idempotent_replay === false && again.idempotent_replay === true && again.payment.id === first.payment.id && n === 1 && s.paid === '1000.00',
        'P6 a retry with the same key records nothing new and returns the original payment', `payments=${n}, paid=${s.paid}`);
      await expectRefusal('P6 the same key with a different amount is refused', 'IDEMPOTENCY_KEY_REUSED', inv.id,
        () => pay(inv.id, { amount: 500, payment_method: 'cash', idempotency_key: key }));
      const other = await issued(1000);
      await expectRefusal('P6 the same key on a different invoice is refused', 'IDEMPOTENCY_KEY_REUSED', other.id,
        () => pay(other.id, { amount: 1000, payment_method: 'cash', idempotency_key: key }));
    });

    // P7. a back-dated payment posts on its own date
    await savepoint(async () => {
      const inv = await issued(4000, { invoice_date: dayOffset(-5) });
      const r = await pay(inv.id, { amount: 1000, payment_method: 'cash', payment_date: dayOffset(-3) });
      const rows = await entryRows('invoice_payment', r.payment.id);
      report(rows.length === 2 && rows[0].day === dayOffset(-3), 'P7 a payment dated three days ago posts on that date', rows[0]?.day);
    });

    // P8. reconciliation across several invoices (report checks 2, 4, 5 and 6)
    await savepoint(async () => {
      const a = await issued(4000);
      const b = await issued(2500);
      const c = await issued(1000);
      const ids = [a.id, b.id, c.id];
      const c0 = await balance(cash.id);
      const k0 = await balance(banks[0].id);
      await pay(a.id, { amount: 1000, payment_method: 'cash' });                                   // partial
      await pay(b.id, { amount: 2950, payment_method: 'bank_transfer', wallet_id: banks[0].id });  // 2,500 + 450 VAT, full
      const r = (await client.query(
        `WITH ids AS (SELECT unnest($2::uuid[]) AS id),
              pay AS (SELECT id FROM invoice_payments WHERE invoice_id IN (SELECT id FROM ids)),
              led AS (
                SELECT SUM(CASE WHEN l.line_type = 'debit' THEN l.amount ELSE -l.amount END) AS net
                  FROM journal_entries e
                  JOIN journal_entry_lines l ON l.journal_entry_id = e.id
                  JOIN chart_of_accounts a ON a.id = l.account_id
                 WHERE e.business_id = $1 AND a.account_code = '1200'
                   AND ((e.reference_type = 'invoice_issue' AND e.reference_id::text IN (SELECT id::text FROM ids))
                     OR (e.reference_type = 'invoice_payment' AND e.reference_id::text IN (SELECT id::text FROM pay)))),
              inv AS (SELECT SUM(balance_due) AS balance, SUM(amount_paid) AS paid FROM invoices WHERE id IN (SELECT id FROM ids)),
              rec AS (SELECT COALESCE(SUM(amount), 0) AS paid, count(*) AS n, count(journal_entry_id) AS with_entry
                        FROM invoice_payments WHERE invoice_id IN (SELECT id FROM ids) AND status = 'recorded')
         SELECT COALESCE((SELECT net FROM led), 0) = (SELECT balance FROM inv) AS receivable_ok,
                (SELECT paid FROM inv) = (SELECT paid FROM rec) AS paid_ok,
                (SELECT n = with_entry FROM rec) AS entries_ok`,
        [businessId, ids])).rows[0];
      report(r.receivable_ok, 'P8 ledger 1200 equals the sum of the open invoice balances');
      report(r.paid_ok, 'P8 the sum of amount_paid equals the sum of recorded payments');
      report(r.entries_ok, 'P8 every recorded payment has its journal entry');
      report(delta(await balance(cash.id), c0) === '1000.00' && delta(await balance(banks[0].id), k0) === '2950.00',
        'P8 each wallet balance rose by exactly its own payments (cash 1,000; bank 2,950)');
    });

    // P9. a closed accounting period refuses the payment (kept last: it closes the current month)
    await savepoint(async () => {
      const inv = await issued(4000);
      await client.query(
        `INSERT INTO accounting_periods (business_id, period_name, period_type, start_date, end_date, status)
         VALUES ($1, 'STEP5B-CHECK closed', 'MONTHLY', date_trunc('month', CURRENT_DATE)::date,
                 (date_trunc('month', CURRENT_DATE) + interval '1 month' - interval '1 day')::date, 'CLOSED')`,
        [businessId]);
      await expectRefusal('P9 a closed accounting period refuses the payment and leaves no payment row', 'PERIOD_LOCKED', inv.id,
        () => pay(inv.id, { amount: 100, payment_method: 'cash' }));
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
