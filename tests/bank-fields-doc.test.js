const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const shared = path.join(root, 'supabase/functions/_shared');

// The functions are ES modules but this repo's package.json is not, so Node can only import a copy
// that sits next to a package.json saying "module".
async function importShared(t, file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alopex-shared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const f of fs.readdirSync(shared)) {
    if (f.endsWith('.ts') && !f.endsWith('.test.ts')) fs.copyFileSync(path.join(shared, f), path.join(dir, f));
  }
  return import(pathToFileURL(path.join(dir, file)).href);
}

// protects=people can trust what the public bank document says about stored personal data;
// fails_when=rawWithoutAccounts starts keeping a field the document says is removed, removes one it
// does not name, or keeps more than the name of the payer or payee
test('the bank fields document says which personal data the app removes', async (t) => {
  const doc = fs.readFileSync(path.join(root, 'docs/research/enable-banking-transaction-fields.md'), 'utf8');
  const section = doc.split('## What the app stores\n')[1]?.split('\n## ')[0].replace(/\s+/g, ' ');
  assert.ok(section, 'the document has a "What the app stores" section');
  const [removed, rest] = section.split(', and keeps only the name from `creditor` and `debtor`.');
  assert.ok(rest, 'the document says only the names of creditor and debtor are kept');
  assert.match(rest, /The other fields stay in the stored `raw` record/);

  const party = { name: 'Example', postal_address: { country: 'IT' }, organisation_id: { other: 'x' } };
  const sent = {
    transaction_amount: { amount: '1.00', currency: 'EUR' },
    credit_debit_indicator: 'CRDT',
    status: 'BOOK',
    creditor: party,
    debtor: party,
    creditor_account: { iban: 'x' },
    debtor_account: { iban: 'x' },
    creditor_agent: { bic_fi: 'x' },
    debtor_agent: { bic_fi: 'x' },
    ultimate_creditor: party,
    ultimate_debtor: party,
    creditor_account_additional_identification: [{ identification: 'x' }],
    debtor_account_additional_identification: [{ identification: 'x' }],
    remittance_information: ['x'],
    reference_number: 'x',
    bank_transaction_code: { code: 'x', sub_code: 'x', description: 'x' },
  };
  const inWords = {
    creditor_agent: 'the agents', debtor_agent: 'the agents',
    ultimate_creditor: 'the ultimate parties', ultimate_debtor: 'the ultimate parties',
  };
  const { rawWithoutAccounts } = await importShared(t, 'transaction-rows.ts');
  const stored = rawWithoutAccounts(sent);

  for (const field of Object.keys(sent)) {
    assert.strictEqual(removed.includes(inWords[field] ?? `\`${field}\``), !(field in stored), field);
  }
  assert.deepStrictEqual([stored.creditor, stored.debtor], [{ name: 'Example' }, { name: 'Example' }]);
  assert.deepStrictEqual(stored.bank_transaction_code, sent.bank_transaction_code);
});
