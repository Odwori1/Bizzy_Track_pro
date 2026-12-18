// backend/scripts/check-step1.mjs
//
// Proves Step 1 (createJournalEntry hardening + P&L netting) against the REAL
// database, with the REAL application code, as the application's own DB user.
//
// Safe to run on live data: every test entry is written inside ONE transaction
// that is always rolled back, and the audit logger is switched off for the run.
// Nothing is kept.
//
// Usage (from the backend/ folder):
//   node scripts/check-step1.mjs <businessId> <userId> [closedPeriodDate]
//
//   businessId        a business that has accounts 1200, 2120 and 4100 active
//   userId            any existing users.id (written to created_by, then rolled back)
//   closedPeriodDate  optional YYYY-MM-DD inside a CLOSED accounting period of
//                     that business; if omitted, a CLOSED period is created
//                     inside the rolled-back transaction and used for the test
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId, closedDate] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step1.mjs <businessId> <userId> [closedPeriodDate YYYY-MM-DD]');
  process.exit(2);
}

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { AccountingService, AccountingError } = await import('../app/services/accountingService.js');

auditLogger.logAction = async () => {}; // keep test entries out of the audit log

let passed = 0;
let failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};

const D = (code, amount) => ({ account_code: code, line_type: 'debit', amount });
const C = (code, amount) => ({ account_code: code, line_type: 'credit', amount });
const entry = (lines, extra = {}) => ({
  business_id: businessId,
  description: 'STEP1-CHECK (rolled back)',
  reference_type: 'step1_check',
  reference_id: crypto.randomUUID(),
  lines,
  ...extra
});

async function main() {
  // ---- P&L first: it uses its own connection, so it sees committed data only.
  const probe = await getClient();
  try {
    const end = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
    const pl = await AccountingService.getProfitLoss(businessId, start, end);
    const { rows } = await probe.query(
      `SELECT COALESCE(SUM(CASE WHEN l.line_type='credit' THEN l.amount ELSE -l.amount END),0) AS net,
              COALESCE(SUM(CASE WHEN l.line_type='credit' THEN l.amount ELSE 0 END),0)        AS credits_only
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE e.business_id = $1 AND e.journal_date BETWEEN $2::date AND $3::date
          AND a.account_code BETWEEN '4000' AND '4999'
          AND e.status = 'posted' AND e.voided_at IS NULL`,
      [businessId, start, end]
    );
    const net = Number(rows[0].net);
    const old = Number(rows[0].credits_only);
    report(Math.abs(pl.revenue.total - net) < 0.005, 'P&L revenue = credits minus debits on 4xxx',
      `service ${pl.revenue.total} vs SQL ${net}`);
    console.log(`      (the old credits-only method would have shown ${old}; difference ${(old - net).toFixed(2)} = discounts/returns it ignored)`);
  } finally {
    probe.release();
  }

  // ---- Everything below happens in ONE transaction that is always rolled back.
  const client = await getClient();
  const savepoint = async (name, fn) => {
    await client.query('SAVEPOINT t');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT t'); }
  };
  const expectError = (name, code, fn, { passthrough = false } = {}) =>
    savepoint(name, async () => {
      try {
        await fn();
        report(false, name, 'no error was thrown');
      } catch (e) {
        const named = e instanceof AccountingError;
        const ok = e.code === code && (passthrough ? !named : named);
        report(ok, name, `got ${e.code}${named ? '' : ' (raw database error)'}`);
      }
    });

  try {
    await client.query('BEGIN');

    const { rows: acc } = await client.query(
      `SELECT account_code FROM chart_of_accounts
        WHERE business_id = $1 AND is_active AND account_code IN ('1200','2120','4100')`, [businessId]);
    if (acc.length !== 3) throw new Error('This business needs active accounts 1200, 2120 and 4100 to run the check.');

    // A. happy path and what it must record
    await savepoint('happy', async () => {
      const e = entry([D('1200', 118), C('4100', 100), C('2120', 18)]);
      const r = await AccountingService.createJournalEntry(e, userId, client);
      const { rows } = await client.query(
        `SELECT je.status, je.posted_at, je.reference_number, je.journal_date::text AS d, je.total_amount::text AS total,
                (SELECT SUM(amount) FROM journal_entry_lines WHERE journal_entry_id = je.id AND line_type='debit')::text  AS dr,
                (SELECT SUM(amount) FROM journal_entry_lines WHERE journal_entry_id = je.id AND line_type='credit')::text AS cr,
                (SELECT to_char(LEAST((now() AT TIME ZONE COALESCE(b.timezone, current_setting('TimeZone')))::date, CURRENT_DATE),'YYYY-MM-DD')
                   FROM businesses b WHERE b.id = je.business_id) AS expected_date
           FROM journal_entries je WHERE je.id = $1`, [r.journal_entry.id]);
      const j = rows[0];
      report(j.status === 'posted' && j.posted_at !== null, 'entry is posted and posted_at is set');
      report(/^JE-\d{8}-[0-9A-F]{8}$/.test(j.reference_number), 'reference number format JE-YYYYMMDD-8hex', j.reference_number);
      report(j.dr === '118.00' && j.cr === '118.00' && j.total === '118.00', 'debits = credits = total_amount = 118.00');
      report(j.d === j.expected_date, 'journal_date is the business-local date', `${j.d} (expected ${j.expected_date})`);
    });

    // B. rounding and size
    await savepoint('round', async () => {
      const r = await AccountingService.createJournalEntry(entry([D('1200', '1.005'), C('4100', '1.005')]), userId, client);
      report(r.lines.every((l) => l.amount === '1.01'), '1.005 stores as 1.01 on both lines');
    });
    await savepoint('big', async () => {
      const r = await AccountingService.createJournalEntry(entry([D('1200', '150000000.00'), C('4100', 150000000)]), userId, client);
      report(r.lines.every((l) => l.amount === '150000000.00'), '150,000,000.00 stores exactly (ledger side of D7)');
    });

    // C. forced failures: each must fail with its code and leave nothing behind
    const unbalanced = entry([D('1200', 100), C('4100', 99.99)]);
    await expectError('0.01 imbalance rejected', 'UNBALANCED_ENTRY',
      () => AccountingService.createJournalEntry(unbalanced, userId, client));
    const { rows: leak } = await client.query(
      `SELECT 1 FROM journal_entries WHERE business_id=$1 AND reference_id=$2`, [businessId, unbalanced.reference_id]);
    report(leak.length === 0, 'rejected entry left no journal row');

    await expectError('future date rejected', 'JOURNAL_DATE_IN_FUTURE',
      () => AccountingService.createJournalEntry(entry([D('1200', 5), C('4100', 5)], { journal_date: '2099-01-01' }), userId, client));
    await expectError('unknown account rejected', 'ACCOUNT_NOT_FOUND',
      () => AccountingService.createJournalEntry(entry([D('1200', 5), C('9999', 5)]), userId, client));
    await expectError('negative amount rejected', 'INVALID_AMOUNT',
      () => AccountingService.createJournalEntry(entry([D('1200', -5), C('4100', -5)]), userId, client));
    await expectError('inactive account rejected', 'ACCOUNT_INACTIVE', async () => {
      await client.query(`UPDATE chart_of_accounts SET is_active = false WHERE business_id=$1 AND account_code='4100'`, [businessId]);
      await AccountingService.createJournalEntry(entry([D('1200', 5), C('4100', 5)]), userId, client);
    });
    await expectError('duplicate (type,id) passes through as 23505', '23505', async () => {
      const dup = entry([D('1200', 5), C('4100', 5)]);
      await AccountingService.createJournalEntry(dup, userId, client);
      await AccountingService.createJournalEntry({ ...dup }, userId, client);
    }, { passthrough: true });

    // closed period: use the date passed in, or build a CLOSED period inside this rolled-back transaction
    {
      let lockDate = closedDate;
      await expectError('closed period rejected', 'PERIOD_LOCKED', async () => {
        if (!lockDate) {
          lockDate = '2020-01-15';
          await client.query(
            `INSERT INTO accounting_periods (business_id, period_name, period_type, start_date, end_date, status)
             VALUES ($1, 'STEP1-CHECK closed period', 'MONTHLY', '2020-01-01', '2020-01-31', 'CLOSED')`,
            [businessId]);
        }
        await AccountingService.createJournalEntry(
          entry([D('1200', 5), C('4100', 5)], { journal_date: lockDate }), userId, client);
      });
    }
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
