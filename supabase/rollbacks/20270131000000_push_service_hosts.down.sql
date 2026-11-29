-- Rollback of 20270131000000_push_service_hosts: any https DNS name passes again, as in
-- 20270118000000. Deleted rows don't come back (they could never get a push).
--   supabase migration repair --status reverted 20270131000000 --linked
create or replace function public.push_endpoint_ok(p_endpoint text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    p_endpoint ~ '^https://' and char_length(p_endpoint) <= 2048
    -- host[:port], without user info: labels of letters, digits and hyphens, at least one dot
    and h ~ '^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\.?$'
    and rtrim(lower(h), '.') !~ '(^|\.)localhost$'
    -- a numeric (or 0x) last label makes the whole host an IPv4 address to URL parsers
    and substring(rtrim(lower(h), '.') from '([^.]*)$') !~ '^([0-9]+|0x[0-9a-f]*)$',
    false)
  from (select regexp_replace(substring(p_endpoint from '^https://([^/?#]*)'), ':[0-9]{1,5}$', '') as h) x
$$;

alter table public.push_subscriptions drop constraint if exists push_subscriptions_valid;
alter table public.push_subscriptions add constraint push_subscriptions_valid
  check (public.push_endpoint_ok(endpoint)
    and char_length(p256dh) <= 256 and p256dh ~ '^[A-Za-z0-9_-]+=*$'
    and char_length(auth) <= 256 and auth ~ '^[A-Za-z0-9_-]+=*$') not valid;
alter table public.push_subscriptions validate constraint push_subscriptions_valid;
