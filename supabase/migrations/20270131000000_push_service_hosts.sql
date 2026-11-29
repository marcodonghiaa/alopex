-- FN-7: push_endpoint_ok (20270118000000) let any DNS name through, so a stored endpoint like
-- https://169.254.169.254.nip.io/x or https://10-0-0-5.sslip.io/x made the notify job (service
-- role) POST to an internal or link-local address every hour: blind, but an SSRF for anyone running
-- the functions inside their own network. Browsers only hand out endpoints on their push services,
-- so only those hosts are allowed now, exactly, with no port or user info:
--   fcm.googleapis.com (Chrome, Edge on Android, most Chromium browsers),
--   updates.push.services.mozilla.com (Firefox), web.push.apple.com (Safari, iOS home screen apps),
--   <name>.notify.windows.com (Edge on Windows: WNS).
-- The table check and claim_push_subscription both use this function, and notify checks the same
-- list before sending (_shared/push.ts). A row on any other host could never get a real push, so it
-- is deleted first; that user only has to turn check-ins on again. Safe to re-run.
create or replace function public.push_endpoint_ok(p_endpoint text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    char_length(p_endpoint) <= 2048
    and p_endpoint ~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com)/',
    false)
$$;

delete from public.push_subscriptions where not public.push_endpoint_ok(endpoint);
alter table public.push_subscriptions drop constraint if exists push_subscriptions_valid;
alter table public.push_subscriptions add constraint push_subscriptions_valid
  check (public.push_endpoint_ok(endpoint)
    and char_length(p256dh) <= 256 and p256dh ~ '^[A-Za-z0-9_-]+=*$'
    and char_length(auth) <= 256 and auth ~ '^[A-Za-z0-9_-]+=*$') not valid;
alter table public.push_subscriptions validate constraint push_subscriptions_valid;
