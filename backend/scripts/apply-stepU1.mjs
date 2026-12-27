//   node scripts/apply-stepU1.mjs --dry    check every anchor, write nothing
//   node scripts/apply-stepU1.mjs          apply
import fs from 'node:fs';
import path from 'node:path';

const dry = process.argv.includes('--dry');
const here = import.meta.dirname;
const fail = (msg) => { console.error('STOPPED:', msg, '\nNothing was changed.'); process.exit(1); };
const at = (p) => path.resolve(here, p);
const paths = {
  page: at('../../frontend/src/app/dashboard/management/invoices/[id]/page.tsx'),
  types: at('../../frontend/src/types/invoices.ts'),
  route: at('../app/routes/invoiceRoutes.js')
};
const text = Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, fs.readFileSync(p, 'utf8')]));
if (text.page.includes('STEPU1')) fail('Step U1 is already applied');
const replace = (file, oldText, newText) => {
  if (text[file].split(oldText).length !== 2) fail(`${file}: anchor not found exactly once: ${oldText.trim().slice(0, 50)}`);
  text[file] = text[file].replace(oldText, () => newText);
};

replace('page', "import { useCurrency } from '@/lib/currency';\n", `import { useCurrency } from '@/lib/currency';
import { apiClient } from '@/lib/api';

// STEPU1: the wallet types each payment method can be received into
const WALLET_TYPES: Record<string, string[]> = {
  cash: ['cash', 'cash_drawer', 'petty_cash', 'safe'],
  bank_transfer: ['bank', 'bank_account', 'savings'],
  cheque: ['bank', 'bank_account', 'savings'],
  mobile_money: ['mobile_money', 'digital_wallet'],
  credit_card: ['bank', 'bank_account', 'savings', 'mobile_money', 'digital_wallet'],
  other: ['cash', 'cash_drawer', 'petty_cash', 'safe', 'bank', 'bank_account', 'savings', 'mobile_money', 'digital_wallet']
};
type PayWallet = { id: string; name: string; wallet_type: string; is_active: boolean };
const newPaymentKey = () => \`pay-\${Date.now()}-\${Math.random().toString(36).slice(2)}\`;
`);
replace('page', "  const [paymentReference, setPaymentReference] = useState('');\n",
  `  const [paymentReference, setPaymentReference] = useState('');
  const [wallets, setWallets] = useState<PayWallet[]>([]);
  const [walletId, setWalletId] = useState('');
  const [paymentKey, setPaymentKey] = useState(newPaymentKey);

  useEffect(() => {
    apiClient.get<PayWallet[]>('/wallets', { is_active: true })
      .then((list) => setWallets(Array.isArray(list) ? list : []))
      .catch((err) => console.error('Failed to load wallets:', err));
  }, []);

  const walletChoices = wallets.filter((w) => w.is_active && WALLET_TYPES[paymentMethod]?.includes(w.wallet_type));
  const selectedWallet = walletChoices.some((w) => w.id === walletId)
    ? walletId
    : walletChoices.length === 1 ? walletChoices[0].id : '';
`);
replace('page', "        reference: paymentReference || undefined\n",
  `        reference: paymentReference || undefined,
        wallet_id: selectedWallet || undefined,
        idempotency_key: paymentKey
`);
replace('page', "      setPaymentAmount('');\n", "      setPaymentKey(newPaymentKey());\n      setPaymentAmount('');\n");
replace('page', `                    <option value="card">Credit Card</option>
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="check">Check</option>
                    <option value="digital">Digital Payment</option>
`, `                    <option value="mobile_money">Mobile Money</option>
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="credit_card">Credit Card</option>
                    <option value="cheque">Cheque</option>
                    <option value="other">Other</option>
`);
const referenceLabel = text.page.indexOf('Reference (Optional)');
const referenceDiv = text.page.lastIndexOf('                <div>\n', referenceLabel);
if (referenceLabel < 0 || referenceDiv < 0) fail('page: the reference field was not found');
text.page = text.page.slice(0, referenceDiv) + `                {walletChoices.length > 0 && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Received into
                    </label>
                    <select
                      value={selectedWallet}
                      onChange={(e) => setWalletId(e.target.value)}
                      className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                      disabled={updating}
                    >
                      <option value="">Choose a wallet</option>
                      {walletChoices.map((w) => (
                        <option key={w.id} value={w.id}>{w.name}</option>
                      ))}
                    </select>
                  </div>
                )}

` + text.page.slice(referenceDiv);
replace('page', '{parseFloat(invoice.balance_due.toString()) > 0 && (',
  "{invoice.status !== 'cancelled' && parseFloat(invoice.balance_due.toString()) > 0 && (");
replace('page', "  partial: 'bg-yellow-100", "  partially_paid: 'bg-yellow-100");

replace('types', 'export interface RecordPaymentData {\n  amount: number;\n  payment_method: string;\n',
  'export interface RecordPaymentData {\n  amount: number;\n  payment_method: string;\n' +
  '  reference?: string;\n  wallet_id?: string;\n  idempotency_key?: string;\n');

// payment history and customer name on the invoice screen
replace('route', '      FROM payments\n      WHERE invoice_id = $1\n',
  "      FROM invoice_payments\n      WHERE invoice_id = $1 AND status = 'recorded'\n");
replace('route', 'LEFT JOIN customers c ON j.customer_id = c.id', 'LEFT JOIN customers c ON i.customer_id = c.id');

if (dry) { console.log('Dry run OK. Nothing written.'); process.exit(0); }
for (const [k, p] of Object.entries(paths)) fs.writeFileSync(p, text[k]);
console.log('Step U1 applied: invoice page, invoice types, invoice route.');
