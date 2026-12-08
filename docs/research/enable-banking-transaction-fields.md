# What Enable Banking sends per transaction

Checked December 2026 against the [Enable Banking API reference](https://enablebanking.com/docs/api/reference/)
and a small sample of stored transactions. Banks can change what they send.

## What the API can send

Always: `transaction_amount`, `credit_debit_indicator`, `status`.

Optional, depends on the bank:

- Dates: `booking_date`, `value_date`, `transaction_date`
- Parties: `creditor`, `debtor`
- Accounts and banks: `creditor_account`, `debtor_account`, `creditor_agent`, `debtor_agent`
- Extra account IDs: `creditor_account_additional_identification`, `debtor_account_additional_identification`
- Text and references: `remittance_information`, `reference_number`, `reference_number_schema`, `note`
- Bank IDs and codes: `entry_reference`, `transaction_id`, `bank_transaction_code`, `merchant_category_code`
- Money: `balance_after_transaction`, `exchange_rate`

## What arrived, per bank

| Field | Revolut | Fineco | Wise | Trade Republic |
|---|---|---|---|---|
| Amount, direction, status, booking date | yes | yes | yes | yes |
| Value date | mostly | yes | no | no |
| `entry_reference` | yes | yes | yes | no |
| Description | yes | yes | yes | no |
| Type code | yes | yes | yes | no |
| Payee and payer name | mostly | sometimes | no | no |
| Card last 4 digits | mostly | no | no | no |
| Exchange rate | foreign currency only (assumed) | none seen | none seen | none seen |
| `reference_number` | no | no | yes | no |

Revolut is inferred from its type codes, not confirmed.

None of these four sent `merchant_category_code`, `balance_after_transaction`, `transaction_date`,
`note` or `transaction_id`.

The app does not store account numbers, agents or party details (see `rawWithoutAccounts` in
`supabase/functions/_shared/transaction-rows.ts`), so this table cannot say how often banks send them.
