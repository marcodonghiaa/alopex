-- Rollback of 20270129000000_claim_push_proof: claim_push_subscription moves any existing endpoint
-- to the caller again, as in 20261231000000.
--   supabase migration repair --status reverted 20270129000000 --linked
create or replace function public.claim_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if p_endpoint is null or length(p_endpoint) > 2048 or p_endpoint !~ '^https://' then
    raise exception 'invalid push endpoint' using errcode = '22023';
  end if;
  if length(p_p256dh) > 256 or length(p_auth) > 256
     or p_p256dh !~ '^[A-Za-z0-9_-]+=*$' or p_auth !~ '^[A-Za-z0-9_-]+=*$' then
    raise exception 'invalid push keys' using errcode = '22023';
  end if;
  -- One statement, so two tabs claiming at once can't hit the unique endpoint.
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
end
$$;

revoke all on function public.claim_push_subscription(text, text, text) from public, anon;
grant execute on function public.claim_push_subscription(text, text, text) to authenticated;
