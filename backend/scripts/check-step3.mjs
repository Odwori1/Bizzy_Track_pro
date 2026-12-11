// backend/scripts/check-step3.mjs
//
// Proves Step 3a (VAT-only mode for sales invoices) end to end: the real
// TaxService, the real calculate_item_tax function, the real application DB
// user and row-level security. Everything runs inside one transaction that is
// always rolled back. Nothing is saved.
//
// Run AFTER migration 1527b is committed and the new taxService.js is in place.
//   node scripts/check-step3.mjs <businessId> <userId>
import dotenv from 'dotenv';
dotenv.config();

const [businessId, userId] = process.argv.slice(2);
if (!businessId || !userId) {
  console.error('Usage: node scripts/check-step3.mjs <businessId> <userId>');
  process.exit(2);
}

const { requestContext } = await import('../app/utils/requestContext.js');
const { getClient } = await import('../app/utils/database.js');
const { TaxService } = await import('../app/services/taxService.js');

let passed = 0;
let failed = 0;
const report = (ok, name, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

async function main() {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const { rows: [biz] } = await client.query(`SELECT country_code FROM businesses WHERE id = $1`, [businessId]);
    if (!biz?.country_code) throw new Error('This business has no country_code; pick one that does.');

    const goods = { businessId, productCategory: 'STANDARD_GOODS', amount: 1000000, customerType: 'company', client };
    const services = { businessId, productCategory: 'SERVICES', amount: 5000000, customerType: 'company', client };

    // 1. Existing behaviour is untouched: the service default equals the raw 8-argument function.
    const raw = (await client.query(
      `SELECT * FROM calculate_item_tax($1, $2, 'STANDARD_GOODS', 1000000, 'sale', 'company', false, CURRENT_DATE)`,
      [businessId, biz.country_code])).rows[0];
    const dflt = await TaxService.calculateItemTax(goods);
    report(dflt.taxCode === raw.tax_type_code && dflt.taxAmount === Number(raw.tax_amount),
      'default call unchanged (matches the raw database function)', `${dflt.taxCode} ${dflt.taxRate}%`);

    // 2. VAT-only: never withholding, correct arithmetic.
    for (const [label, p] of [['goods/company', goods], ['services/company 5,000,000', services]]) {
      const vat = await TaxService.calculateItemTax({ ...p, excludeWithholding: true });
      report(!vat.isWithholding && /^VAT/.test(vat.taxCode), `VAT-only ${label} is VAT, not withholding`,
        `${vat.taxCode} ${vat.taxRate}%`);
      report(vat.taxAmount === round2(p.amount * vat.taxRate / 100), `VAT-only ${label} tax amount is rate x amount`,
        `${vat.taxAmount}`);
      report(!!vat.taxId && vat.taxId === vat.taxTypeId, `VAT-only ${label} returns the tax type id`);
    }

    // 3. Whole invoice, one connection, every line VAT-only.
    const inv = await TaxService.calculateInvoiceTax(
      [{ productCategory: 'STANDARD_GOODS', amount: 1000000 }, { productCategory: 'SERVICES', amount: 5000000 }],
      businessId, null, { excludeWithholding: true, client });
    report(inv.totals.withholdingCount === 0 && inv.totals.totalTaxAmount > 0,
      'invoice-level calculation: no withholding lines, VAT total > 0', `${inv.totals.totalTaxAmount}`);

    // 4. A business with no country is an error, not a silent 'UG'.
    await client.query('SAVEPOINT c');
    try {
      await client.query(`UPDATE businesses SET country_code = NULL WHERE id = $1`, [businessId]);
      try {
        await TaxService.calculateItemTax({ ...goods, excludeWithholding: true });
        report(false, 'missing country is refused', 'no error thrown');
      } catch (e) {
        report(e.code === 'TAX_COUNTRY_MISSING', 'missing country is refused', `got ${e.code}`);
      }
    } catch (e) {
      console.log(`SKIP  missing-country test (could not null the country here: ${e.message})`);
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT c');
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
