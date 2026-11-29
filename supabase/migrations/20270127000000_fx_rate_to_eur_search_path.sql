-- DB-3: pin fx_rate_to_eur's search_path to '' (the repo convention; the advisor's mutable
-- search_path lint). Every name in it is already qualified and it runs as the caller, so nothing
-- changes today; a later edit with a bare name can't follow the caller's path. A SET clause stops
-- the planner inlining this SQL function (20270106000000 kept it out for that): measured on 200k
-- rows, a sum over fx_rate_to_eur took about 5 to 9% longer, and the lookup still uses
-- idx_fx_rates_currency_date.
alter function public.fx_rate_to_eur(text, date) set search_path = '';
