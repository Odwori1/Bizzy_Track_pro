// backend/scripts/check-step5-0.mjs
//
// Step 5-0, item 2. Replays the OTHER writers of createJournalEntry (wallet adjustments, wallet
// transfers, manual entries, the inventory-purchase helper, a COGS-shaped entry) through the real
// service code, as the application's DB user, and shows which of them the stricter Step 1 rules
// now refuse. It calls the SERVICES (the code the endpoints call), so no login or token is needed.
//
// What it writes:
//   A. wallet adjustments and one transfer COMMIT in the test business (those services open their
//      own connection). Every description starts with "STEP5-0 REPLAY". Each income is reversed by
//      a matching expense. The transfer moves 1.00 from the wallet with the highest balance to
//      another wallet on the same account and is NOT reversed (the other wallet's balance may be
//      negative, and the transfer guard refuses to take money out of it).
//   B, C, D. run inside ONE transaction that is always rolled back. Nothing is kept.
//
// PASS/FAIL lines are things that must work. NOTE lines show how a case behaves today and need your
// eyes, not a verdict. SKIP means the business lacks an account the case needs (a seeding gap).
//
//   node scripts/check-step5-0.mjs <businessId> <userId>
import crypto from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step5-0.mjs <businessId> <userId>');
  process.exit(2);
}

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { auditLogger } = await import('../app/utils/auditLogger.js');
const { AccountingService } = await import('../app/services/accountingService.js');
const { WalletService } = await import('../app/services/walletService.js');
auditLogger.logAction = async () => {};

let passed = 0;
let failed = 0;
let skipped = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
  return ok;
};
const skip = (name, detail = '') => {
  skipped++;
  console.log(`SKIP  ${name}${detail ? '  -> ' + detail : ''}`);
};
const note = (name, detail = '') => console.log(`NOTE  ${name}${detail ? '  -> ' + detail : ''}`);

const MISSING_ACCOUNT = ['ACCOUNT_NOT_FOUND', 'ACCOUNT_INACTIVE'];

async function expectOk(name, fn) {
  try {
    const detail = await fn();
    return report(true, name, detail || '');
  } catch (e) {
    if (MISSING_ACCOUNT.includes(e.code)) {
      skip(name, `${e.code}: ${e.message}`);
      return false;
    }
    return report(false, name, `${e.code || ''} ${e.message}`);
  }
}

async function learn(name, fn) {
  try {
    const detail = await fn();
    note(`${name} ACCEPTED`, detail || '');
  } catch (e) {
    note(`${name} REFUSED`, `${e.code || 'error'}: ${e.message}`);
  }
}

const D = (code, amount) => ({ account_code: code, line_type: 'debit', amount, description: 'STEP5-0 REPLAY' });
const C = (code, amount) => ({ account_code: code, line_type: 'credit', amount, description: 'STEP5-0 REPLAY' });

async function main() {
  // ---- fixtures: what this business has
  const probe = await getClient();
  let wallets;
  let accounts;
  try {
    wallets = (await probe.query(
      `SELECT w.id, w.name, w.wallet_type, w.current_balance::text AS balance, ca.account_code
         FROM money_wallets w
         LEFT JOIN chart_of_accounts ca ON ca.id = w.gl_account_id
        WHERE w.business_id = $1 AND w.is_active
        ORDER BY ca.account_code, w.name`, [businessId])).rows;
    accounts = new Set((await probe.query(
      `SELECT account_code FROM chart_of_accounts WHERE business_id = $1 AND is_active`, [businessId]
    )).rows.map((r) => r.account_code));
  } finally {
    probe.release();
  }
  const byCode = (code) => wallets.filter((w) => w.account_code === code);
  const cash = byCode('1110')[0];
  const banks = byCode('1120').sort((a, b) => Number(b.balance) - Number(a.balance));
  const mobile = byCode('1130')[0];
  const noGl = wallets.find((w) => !w.account_code);
  if (!cash || banks.length < 2 || !mobile) {
    throw new Error('This check needs a cash wallet (1110), two wallets on 1120 and a mobile-money wallet (1130).');
  }

  // ---- A. wallet writers (committed in the test business)
  console.log('\n--- A. wallet adjustments and transfers (committed in this test business)');
  const adjust = (wallet, type, category, amount, label) => WalletService.recordTransaction(
    businessId,
    { wallet_id: wallet.id, transaction_type: type, adjustment_category: category, amount, description: `STEP5-0 REPLAY ${label}` },
    userId
  ).then((r) => `balance now ${r.new_balance}`);

  if (await expectOk('A1 income on the cash wallet (cash_overage 10.00)',
    () => adjust(cash, 'income', 'cash_overage', 10, 'cash overage'))) {
    await expectOk('A2 reverse it: expense on the cash wallet (cash_shortage 10.00)',
      () => adjust(cash, 'expense', 'cash_shortage', 10, 'reverse cash overage'));
  }
  if (await expectOk('A3 income of 10.005 on a bank wallet is stored as 10.01 (bank_interest)',
    () => adjust(banks[0], 'income', 'bank_interest', 10.005, 'three decimals'))) {
    await expectOk('A4 reverse it: expense 10.01 on the same wallet (bank_fee)',
      () => adjust(banks[0], 'expense', 'bank_fee', 10.01, 'reverse three decimals'));
  }
  await expectOk(`A5 transfer 1.00 between two wallets on account 1120 (${banks[0].name} -> ${banks[1].name})`, async () => {
    const r = await WalletService.transferBetweenWallets(
      businessId,
      { from_wallet_id: banks[0].id, to_wallet_id: banks[1].id, amount: 1, description: 'STEP5-0 REPLAY transfer' },
      userId
    );
    return `new balances ${JSON.stringify(r.new_balances)}`;
  });
  if (noGl) {
    try {
      await adjust(noGl, 'income', 'other_income', 1, 'wallet without a GL account');
      report(false, 'A6 a wallet with no GL account is refused', 'it was accepted');
    } catch (e) {
      report(/not linked/i.test(e.message), 'A6 a wallet with no GL account is refused with a clear message', e.message);
    }
  }

  // ---- B, C, D: everything below is rolled back
  const client = await getClient();
  const sp = (fn) => async () => {
    await client.query('SAVEPOINT t');
    try { return await fn(); } finally { await client.query('ROLLBACK TO SAVEPOINT t'); }
  };
  const entry = (lines, extra = {}) => ({
    business_id: businessId,
    description: 'STEP5-0 REPLAY (rolled back)',
    reference_type: 'manual_entry',
    lines,
    ...extra
  });
  const post = async (e) => {
    const r = await AccountingService.createJournalEntry(e, userId, client);
    const d = (await client.query(`SELECT journal_date::text AS d FROM journal_entries WHERE id = $1`, [r.journal_entry.id])).rows[0].d;
    return `${r.journal_entry.reference_number} dated ${d}`;
  };

  try {
    await client.query('BEGIN');
    const dbToday = (await client.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;

    console.log('\n--- B. manual journal entries (rolled back)');
    await expectOk('B1 manual entry as the screen sends it (reference_type manual_entry, no reference_id)',
      sp(() => post(entry([D('1110', 100), C('4100', 100)]))));
    await learn('B2 reference_type "adjustment" with an empty reference_id',
      sp(() => post(entry([D('1110', 100), C('4100', 100)], { reference_type: 'adjustment', reference_id: '' }))));
    await expectOk('B3 amounts with 4 decimals (100.0049 on both sides) round to 100.00',
      sp(() => post(entry([D('1110', 100.0049), C('4100', 100.0049)]))));
    await learn(`B4 journal_date sent as a Date at UTC midnight of ${dbToday} (compare the date shown)`,
      sp(() => post(entry([D('1110', 5), C('4100', 5)], { journal_date: new Date(`${dbToday}T00:00:00Z`) }))));

    console.log('\n--- C. inventory-purchase helper (rolled back)');
    const inv = (method, wallet) => sp(async () => {
      const r = await AccountingService.createJournalEntryForInventoryPurchase({
        business_id: businessId, quantity: 2, unit_cost: 50, total_amount: 100,
        payment_method: method, wallet_id: wallet ? wallet.id : null
      }, userId, client);
      return r.journal_entry.reference_number;
    });
    if (accounts.has('1300') && accounts.has('2100')) {
      await expectOk('C1 paid in cash, with the cash wallet', inv('cash', cash));
      await expectOk(`C2 paid by bank, with wallet "${banks[0].name}"`, inv('bank', banks[0]));
      await expectOk(`C3 paid by bank, with wallet "${banks[1].name}" (second wallet on 1120)`, inv('bank', banks[1]));
      await expectOk('C4 paid by mobile money, with the mobile wallet', inv('mobile_money', mobile));
      await expectOk('C5 on account (accounts payable, no wallet)', inv('accounts_payable', null));
      await learn('C6 paid by bank WITHOUT a wallet_id (two wallets share 1120)', inv('bank', null));
      await learn('C7 paid in cash WITHOUT a wallet_id', inv('cash', null));
    } else {
      skip('C1-C7 inventory purchase', 'this business has no active 1300 and/or 2100');
    }

    console.log('\n--- D. COGS-shaped entry, as inventoryAccountingService builds it (rolled back)');
    if (accounts.has('5100') && accounts.has('1300')) {
      const cogs = (amount) => sp(async () => {
        const r = await AccountingService.createJournalEntry({
          business_id: businessId,
          description: 'STEP5-0 REPLAY COGS (rolled back)',
          journal_date: new Date(),
          reference_type: 'pos_transaction',
          reference_id: crypto.randomUUID(),
          lines: [
            { account_code: '5100', description: 'COGS', amount, line_type: 'debit' },
            { account_code: '1300', description: 'Inventory', amount, line_type: 'credit' }
          ]
        }, userId, client);
        return r.journal_entry.reference_number;
      });
      await expectOk('D1 COGS built from a float sum (0.1 + 0.2)', cogs(0.1 + 0.2));
      await learn('D2 COGS that is positive but rounds to zero cents (0.004)', cogs(0.004));
    } else {
      skip('D1-D2 COGS entry', 'this business has no active 5100 and/or 1300');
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
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped. Section A committed rows in this test business; B-D saved nothing.`);
process.exit(failed ? 1 : 0);
