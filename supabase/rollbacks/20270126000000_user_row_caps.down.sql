-- Rollback of 20270126000000_user_row_caps: no per-user row caps.
--   supabase migration repair --status reverted 20270126000000 --linked
do $$
declare
  t text;
begin
  foreach t in array array['transactions', 'spend_history', 'splitwise_expenses', 'holding_trades', 'investment_events',
    'net_worth_history', 'net_worth_reconstructed', 'splitwise_balances', 'merchant_aliases', 'category_budgets',
    'category_rules', 'payer_links', 'subscription_billing_overrides', 'accounts', 'user_categories',
    'portfolio_holdings', 'crypto_holdings', 'cd_holdings', 'pending_bank_consents', 'push_subscriptions'] loop
    execute format('drop trigger if exists user_row_cap on public.%I', t);
  end loop;
end $$;
drop function if exists public.enforce_user_row_cap();
drop index if exists public.pending_bank_consents_user_id_idx;
drop index if exists public.push_subscriptions_user_id_idx;
