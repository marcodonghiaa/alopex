# What Enable Banking sends per transaction

Checked December 2026. Banks can change what they send.

Sources:

- The [Enable Banking API reference](https://enablebanking.com/docs/api/reference/), for what can be sent.
- Enable Banking's own per-bank overview, which needs a sign-in. It shows how often each field
  arrives, but not how many transactions it looked at, and it does not show the text itself.
- A small sample of stored transactions from four banks: Revolut, Fineco, Wise and Trade Republic.

A field or code we did not see can still exist, and the overview does not list every field. It counts
each field on its own, so it cannot show which fields arrive together on one transaction.

## What the API can send

Always: `transaction_amount`, `credit_debit_indicator`, `status`.

Optional, depends on the bank:

- Dates: `booking_date`, `value_date`, `transaction_date`
- Parties: `creditor` (who receives the money), `debtor` (who pays)
- Accounts and banks: `creditor_account`, `debtor_account`, `creditor_agent`, `debtor_agent`
- Extra account IDs: `creditor_account_additional_identification`, `debtor_account_additional_identification`
- Text and references: `remittance_information`, `reference_number`, `reference_number_schema`, `note`
- Bank IDs and codes: `entry_reference`, `transaction_id`, `bank_transaction_code`, `merchant_category_code`
- Money: `balance_after_transaction`, `exchange_rate`

`bank_transaction_code` has three optional parts: `code`, `sub_code` and `description`. There is no
fixed list: each bank uses its own values.

## Money in: what explains it, per bank

Personal accounts. "Name" is the payer's name, "text" is `remittance_information`, "code" is
`bank_transaction_code.code`.

| What arrives | Banks |
|---|---|
| Nothing: only date, amount, direction and status | Trade Republic (Italy, Germany, France) |
| Text only | BPER, BancoPosta, Postepay, Crédit Agricole Italia, Isybank, UniCredit, Intesa Sanpaolo, Mediolanum, Monte dei Paschi, Credito Emiliano, BNP Paribas (France), Boursorama (France), Santander (Spain) |
| Text and a code, no name | Banco BPM, BNL |
| Text and a code, name sometimes | Wise, Revolut (Italy), Fineco, HYPE |
| Text, and a type only in `description`, no name | ING (Italy) |
| Name, text, and a type only in `description` | ING (Germany, Netherlands) |
| Name and text, no code | Comdirect |
| Name, text and a code, always or mostly | Banca Sella, bunq, N26, BBVA, Vivid, Revolut (France), DKB, Consorsbank, Deutsche Bank, Rabobank, CaixaBank |
| Name and a code, text rarely or never | C24, PayPal |
| A code, name sometimes, no text | Klarna |

Trade Republic is the only bank we found where every credit arrives with nothing that explains it.

The same bank can differ by country and by account type:

- Wise often sends a payer name in Italy, less often in Germany, and we saw none for business accounts.
- Revolut rarely sends a payer name for personal accounts in Italy, but does in France and for business accounts.

## Money out

We checked fewer banks for money out.

- Revolut, N26 and PayPal nearly always send the payee's name. Wise and Fineco almost never do.
- Wise, Revolut, Fineco, Banco BPM, BPER, BancoPosta and UniCredit send text. N26 often does not, and PayPal sends none.
- Trade Republic sends nothing that explains the payment, as for money in.

## Other fields

- `booking_date`: HYPE sometimes leaves it out. The app then uses `value_date`, then `transaction_date`.
- `value_date`: Trade Republic and Wise do not send it.
- `transaction_date`: sent by PayPal, Klarna, bunq, ING and BNP Paribas.
- `entry_reference`: in our stored sample, Revolut, Fineco and Wise send it and Trade Republic does not.
- `reference_number`: Wise sends it.
- `exchange_rate`: sometimes sent by Revolut.
- `balance_after_transaction`: sent by Klarna.
- `merchant_category_code`, `note`, `transaction_id`: not seen in our stored sample of four banks.

## What a code can and cannot prove

- Salary: Rabobank, ING (Germany) and Consorsbank can mark salary or pension payments.
- Refund: Revolut marks card refunds. C24 and Vivid can send codes for returned or repaid money.
- Transfer from the person's own savings account: Rabobank can say so in `description`.
- Interest: we saw no code that we could confirm as interest.

A missing mark proves nothing: a salary can also arrive as an ordinary transfer.

## What the app stores

Before saving a transaction, the app removes `creditor_account`, `debtor_account`, the agents and the
ultimate parties, and keeps only the name from `creditor` and `debtor`. The other fields stay in the
stored `raw` record. See `rawWithoutAccounts` in `supabase/functions/_shared/transaction-rows.ts`.
Of the bank's code, only `code` gets its own column: `sub_code` and `description` stay in `raw`.
