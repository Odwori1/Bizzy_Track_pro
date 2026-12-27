//   node scripts/apply-stepB1.mjs --dry    count what would change
//   node scripts/apply-stepB1.mjs          apply
// The query validator turns "true" into a boolean; comparing that with the text 'true' gave false.
import fs from 'node:fs';
import path from 'node:path';

const dry = process.argv.includes('--dry');
const app = path.resolve(import.meta.dirname, '../app/controllers');
const expected = {
  walletController: 1, productController: 4, supplierController: 1, inventoryController: 3,
  departmentController: 1, workforceController: 1, seasonalPricingController: 3
};
const changes = {};
for (const [name, count] of Object.entries(expected)) {
  const file = path.join(app, `${name}.js`);
  const code = fs.readFileSync(file, 'utf8');
  const pattern = /(?<![\w.)])(\w+) === 'true'/g;
  const found = code.match(pattern)?.length || 0;
  if (found !== count) {
    console.error(`STOPPED: ${name}.js has ${found} matches, expected ${count}. Nothing was changed.`);
    process.exit(1);
  }
  changes[file] = code.replace(pattern, "String($1) === 'true'");
}
if (dry) { console.log('Dry run OK: 14 comparisons in 7 files. Nothing written.'); process.exit(0); }
for (const [file, code] of Object.entries(changes)) fs.writeFileSync(file, code);
console.log('Step B1 applied: 14 comparisons in 7 files.');
