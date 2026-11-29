-- Rollback of 20270127000000_fx_rate_to_eur_search_path: fx_rate_to_eur runs with the caller's
-- search_path again, as in 20270106000000.
--   supabase migration repair --status reverted 20270127000000 --linked
alter function public.fx_rate_to_eur(text, date) reset search_path;
