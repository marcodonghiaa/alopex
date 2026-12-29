<div align="center">

# 💸 Alopex

**A self-hosted net worth tracker for European bank accounts, brokerage and crypto.**
Your data lives in your own Supabase project. No SaaS, no subscription.

[![Tests](https://github.com/marcodonghiaa/alopex/actions/workflows/test.yml/badge.svg)](https://github.com/marcodonghiaa/alopex/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node 22](https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3ECF8E?logo=supabase&logoColor=white)
![PSD2](https://img.shields.io/badge/PSD2-2000%2B%20EU%20banks-blue)

![Dashboard](https://raw.githubusercontent.com/marcodonghiaa/alopex-web/main/docs/screenshots/net-worth.png)

</div>

> This repo is the **backend**: sync scripts, Supabase Edge Functions and migrations.
> The dashboard is [**alopex-web**](https://github.com/marcodonghiaa/alopex-web).

## ✨ Features

| | |
|---|---|
| 🏦 **Bank sync** | PSD2 open banking via [Enable Banking](https://enablebanking.com): Revolut, Wise, Fineco and 2000+ other European banks. Multi-user. |
| 🏷️ **Categorization** | Your own `category_rules` first, Gemini for the rest. Hand-set categories are never overwritten. The Gemini key is recommended but optional: without it, or when Gemini fails, your rules still run. |
| 🔁 **Subscription detection** | Every transaction is marked `Subscription` or `One-time`. |
| 🔀 **Flow detection** | `spend`, `income` or `transfer`, so exchanges and top-ups don't count as income. A credit the bank says nothing about is `uncounted`: in your balance, not in your income. |
| 📈 **Portfolio and crypto** | Prices from Yahoo Finance, Coinbase (read-only key) and CoinGecko. |
| 💱 **FX** | Daily EUR rates from Frankfurter/ECB, history backfilled on first run. |
| 🔔 **"Worth it?" prompts** | Web Push after discretionary purchases. |

**Trade-offs:** European (PSD2) banks only, and you renew bank access every 180 days. The sync runs inside your own Supabase project (pg_cron + Edge Functions): no computer has to stay on.

## 🧭 How it works

```mermaid
flowchart LR
    Bank[(Banks<br/>Enable Banking)] --> SYNC[sync-bank]
    CRON[pg_cron<br/>4 times a day] --> SYNC
    SYNC --> DB[(Supabase<br/>Postgres + RLS)]
    DB --> POST[post-sync<br/>rules, Gemini, flows, refunds]
    POST --> DB
    PRICES[sync-prices<br/>FX, Yahoo, Coinbase, CoinGecko] --> DB
    DB --> REC[detect-recurring]
    DB --> UI[alopex-web<br/>dashboard]
    DB --> PUSH[notify<br/>Web Push]
```

`npx create-alopex` schedules everything with pg_cron inside your Supabase project ([`20261118000000_schedule_sync.sql`](supabase/migrations/20261118000000_schedule_sync.sql), times in [`20261224000000_bank_sync_hours.sql`](supabase/migrations/20261224000000_bank_sync_hours.sql)). **4 times a day**, at 05:17, 11:17, 16:17 and 21:17 UTC (06, 12, 17, 22 CET; banks typically cap unattended access at about 4 calls a day per account, so there is no night run), for every linked user:

1. `sync-bank` pulls balances and new transactions, with a 7-day overlap because banks post late, and marks payments between your own accounts.
2. `post-sync` fills merchant keys, applies your rules and past choices, then Gemini, for categories; marks `Subscription` or `One-time`; categorizes Splitwise expenses; marks `spend`, `income` or `transfer` (your flow rules, your own accounts, the bank's code), or `uncounted` for a credit with no name, text or code; suggests transfer pairs; then pairs each card refund with its original charge (same account, merchant, amount and currency, within 90 days) and marks both `refunded` so neither counts. A flow you set by hand, or a transfer from a rule, is never changed. Refund pairing also covers rows a rule marked "not a transfer" and rows synced before flows were tracked (`legacy`).
3. `sync-prices` stores daily EUR rates and prices your stocks, ETFs and crypto.
4. `detect-recurring` updates the subscription radar.

A newly linked bank doesn't wait for the next run: its first sync starts right after linking.

`notify` sends "worth it?" prompts hourly and the bank-access reminder daily. Everything covers every user; only the Coinbase sync is single-user (your own API key).

Bank linking and the dashboard's other server-side actions (account deletion, holdings, statements, rules) run as Supabase Edge Functions, see [`supabase/functions/README.md`](supabase/functions/README.md).

**Built to keep running:** every outbound call has a timeout, each post-sync step runs on its own so one failing step doesn't stop the others, and one user's failing rows can't block anyone else's classification.

## 🚀 Getting started

Want to look first? Try the [live demo](https://app.alopex.finance/demo): fake data, no sign-up.

Your own copy takes about **30 minutes**, and no computer has to stay on afterwards. Most of the time goes into Enable Banking's signup. The one command needs Node 20+ on your computer.

### 1. Create the accounts (about 15 minutes)

| Account | What it's for | Cost |
|---|---|---|
| [Supabase](https://supabase.com/dashboard) | your database and login | free tier is enough |
| [Enable Banking](https://enablebanking.com) | the PSD2 connection to your banks | free for your own accounts |
| [Vercel](https://vercel.com/signup) | puts the dashboard online over HTTPS | free Hobby plan |
| [Gemini API key](https://aistudio.google.com/apikey) | AI categories and subscription detection | free tier; optional, recommended. Each new transaction (name, description, amount), each Splitwise expense description and any statement PDF you import go to Google; on the free tier Google may use them to improve its models, a paid-tier key opts out |

In Enable Banking, sign up only; setup tells you when to create the app and gives the exact redirect URL.

### 2. Run the setup (about 10 minutes)

**One command (Mac, Linux or Windows, needs [Node 20+](https://nodejs.org)):**

```bash
npx create-alopex
```

It downloads both apps into `./alopex`, signs you in to Supabase and Vercel in your browser, creates the project, tables, Edge Functions and your login, turns on the scheduled sync inside Supabase (pg_cron: no computer, fork or GitHub Actions needed), walks you through Enable Banking and puts the dashboard online. To update, run `npx create-alopex@latest` from the same place or inside the install. See [installer/README.md](installer/README.md).

### 4. Link a bank and add your investments

Sign in on your dashboard. On **Accounts**, use **Connect a bank**: balances show at once, and the first sync of transactions starts right away (a minute or two). On **Portfolio**, **Add an investment** finds yours by name, ticker or ISIN; on **Crypto**, **Add a coin**. A checklist on the dashboard shows what's left.

Bank access lasts 180 days. Two weeks before it ends the Accounts page shows a **Renew access** banner, and you get a push notification the day the banner appears, then 7 days, 1 day and on the day it expires.

### Splitwise (optional)

Alopex can read your Splitwise expenses by itself, 4 times a day after each bank sync and on **Sync now**, so your spending counts only your share of what you split. Each person connects their own account with a personal API key, and **Splitwise gives API keys only to accounts with an active Splitwise Pro subscription** (the account that registers the app needs Pro, so each person needs their own). No Pro? Import the file you export from a Splitwise group instead (**Import a Splitwise file**): it works for everyone, without Pro.

1. Sign in at [secure.splitwise.com/apps](https://secure.splitwise.com/apps) and register an app (any name; the homepage and callback URLs don't matter for a personal key).
2. On the app's page, generate an **API key** and copy it.
3. In Alopex, paste it under Splitwise and confirm that Alopex may read your Splitwise expenses.

Shares of expenses someone else paid come in by themselves. Expenses you paid and settle-ups wait on a review list: link each to its bank payment (the payment then counts only your share, or becomes a transfer), count it if you paid outside your linked banks, or dismiss it. Edits and deletions in Splitwise follow; a category or description you change in Alopex stays. Shares you already imported from a Splitwise CSV are recognised, not doubled.

Privacy: the key is stored in Supabase Vault in your own project, never in a table column, and only the `sync-splitwise` function reads it; Alopex only reads from Splitwise, never writes. **Disconnect** deletes the key (and, if you choose, the expenses the sync added; your CSV imports stay); deleting your account deletes both. Splitwise's [API terms](https://dev.splitwise.com/) allow it for your own account and **not for commercial use**: don't offer Splitwise sync as part of a paid service without Splitwise's permission.

Run `npx create-alopex@latest` again any time: it keeps what's in `.env`, asks only for what's missing, and applies new migrations and functions. Forgot your password? **Forgot password?** on the sign-in page emails you a reset link. Supabase's built-in mailer is rate-limited and may not deliver, so you can also set a new one from your install's `backend` folder (Node 20+):

```bash
read -r -p "Email: " SETUP_EMAIL; read -r -s -p "New password: " SETUP_PASSWORD; echo
SETUP_EMAIL="$SETUP_EMAIL" SETUP_PASSWORD="$SETUP_PASSWORD" node --env-file=.env first-user.js --reset
```

<details>
<summary><b>Manual setup</b></summary>

1. Create a Supabase project, then `supabase link --project-ref <ref>` and `supabase db push --linked`.
2. In Enable Banking, create a Production application with redirect URL `https://<ref>.supabase.co/functions/v1/bank-consent-callback` (must match exactly). Activate it by linking one of your own accounts in their panel.
3. Deploy the functions and set `ENABLE_BANKING_APP_ID` and `ENABLE_BANKING_PRIVATE_KEY` as Edge Function secrets. (`FRONTEND_URL` is optional: the dashboard registers its own address when you sign in.)
4. In the dashboard, **Authentication -> Users -> Add user** (tick auto-confirm) to create your login.
5. **Authentication -> Sign In / Providers -> User Signups**: turn off *Allow new users to sign up*. Supabase leaves it on, which lets anyone who finds your project URL create an account.
6. Deploy the dashboard ([alopex-web](https://github.com/marcodonghiaa/alopex-web)) with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`.
7. **Authentication -> URL Configuration**: set *Site URL* to your dashboard's address and add `<dashboard address>/reset-password` under *Redirect URLs*. Otherwise the password-reset email opens `localhost:3000`. Do it again if the dashboard's address changes.
8. **Authentication -> Sign In / Providers -> Email**: turn on *Require current password when changing password*, so changing the password in Settings needs the current one on the server too, and set *Minimum password length* to 12 (the dashboard is on the internet).

</details>

## 🛠️ Everyday commands

| Task | How |
|---|---|
| Update to the latest version | `npx create-alopex@latest` in your install |
| Re-apply changed category rules | **Apply to past transactions** on the Rules page |
| Run the tests | `npm test` |

## 🗄️ Data model

Every per-user table is Row Level Security scoped to `auth.uid() = user_id`. `fx_rates` is shared, read-only reference data; server-only tables (such as `splitwise_connections`) have no client access.

| Area | Tables |
|---|---|
| Banking | `accounts`, `transactions` (primary key `(account_uid, entry_reference)`), `net_worth_snapshots`, `fx_rates` |
| Rules | `category_rules`, `subscription_billing_overrides` |
| Investments | `portfolio_holdings` / `portfolio_snapshots`, `crypto_holdings` / `crypto_snapshots` |
| Splitwise | `splitwise_expenses` (your shares), `splitwise_review` (to link or count), `splitwise_balances`; `splitwise_connections` is server-only (no dashboard access), its API key lives in Vault |

The dashboard reads `security_invoker` views such as `v_net_worth_daily`, `v_transactions_eur` and `v_subscriptions`. Schema changes live in [`supabase/migrations`](supabase/migrations).

## 🔒 Security

- `.env` and `*.pem` are gitignored. The Enable Banking key authenticates your app, so treat it like a password.
- The dashboard only uses the publishable key. The secret key stays in the Edge Functions and your local `.env`.
- A Postgres trigger blocks users from editing bank-sourced columns on `transactions`. Only category, type, flow, split and worth-it fields are writable.
- Two-step sign-in (authenticator app, set up in Settings) is enforced by the database: once a user has an authenticator, a session without the code gets nothing from the API. See UPGRADING.md for recovery.
- The bank-linking `state` is a single-use token, not a user id, and error text is never reflected into the redirect.
- Bank text is sent to the LLM as untrusted data, in per-user batches.
- The Coinbase integration uses a read-only key.

## 🤝 Contributing

Tests run on every push and pull request. See [CONTRIBUTING.md](CONTRIBUTING.md).

## 📄 License

[MIT](LICENSE)
