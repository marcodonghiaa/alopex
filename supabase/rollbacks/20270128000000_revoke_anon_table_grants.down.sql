-- Rollback of 20270128000000_revoke_anon_table_grants: anon gets back every privilege on the tables
-- and views that had it before, and authenticated TRUNCATE, REFERENCES and TRIGGER, plus the
-- Supabase default privileges for new tables. Tables that revoked anon themselves stay revoked.
--   supabase migration repair --status reverted 20270128000000 --linked
grant all on public.accounts, public.category_rules, public.cd_holdings, public.crypto_holdings,
  public.crypto_snapshots, public.fx_rates, public.merchant_aliases, public.net_worth_history,
  public.net_worth_reconstructed, public.net_worth_snapshots, public.pending_bank_consents,
  public.portfolio_holdings, public.portfolio_snapshots, public.push_subscriptions,
  public.spend_history, public.splitwise_balances, public.splitwise_expenses,
  public.subscription_billing_overrides, public.transactions,
  public.v_bank_accounts_latest, public.v_crypto_latest, public.v_income_vs_expenses_monthly,
  public.v_net_worth_daily, public.v_net_worth_eur, public.v_portfolio_latest,
  public.v_spend_by_category_monthly, public.v_splitwise_eur, public.v_subscriptions,
  public.v_transactions_eur
  to anon;
grant truncate, references, trigger on public.accounts, public.category_rules, public.cd_holdings,
  public.crypto_holdings, public.crypto_snapshots, public.fx_rates, public.merchant_aliases,
  public.net_worth_history, public.net_worth_reconstructed, public.net_worth_snapshots,
  public.pending_bank_consents, public.portfolio_holdings, public.portfolio_snapshots,
  public.push_subscriptions, public.spend_history, public.splitwise_balances,
  public.splitwise_expenses, public.subscription_billing_overrides, public.transactions,
  public.user_categories,
  public.v_bank_accounts_latest, public.v_crypto_latest, public.v_income_vs_expenses_monthly,
  public.v_net_worth_daily, public.v_net_worth_eur, public.v_portfolio_latest,
  public.v_spend_by_category_monthly, public.v_splitwise_eur, public.v_subscriptions,
  public.v_transactions_eur
  to authenticated;
alter default privileges in schema public grant all on tables to anon;
alter default privileges in schema public grant truncate, references, trigger on tables to authenticated;
