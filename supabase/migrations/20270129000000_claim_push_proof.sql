-- DB-5: claim_push_subscription (20261231000000, H018) moved an existing endpoint to whoever
-- claimed it, so a user who learned another user's endpoint URL (a log, a screenshot, a shared
-- browser profile) could take that device's pushes. Now another user's endpoint moves only when the
-- caller sends the stored p256dh and auth too: the browser that holds the subscription has them
-- (pushManager.getSubscription() hands back the same keys), someone with the URL alone does not.
-- The owner can still refresh their own keys. Otherwise it refuses, and nothing changes.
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
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth
    where public.push_subscriptions.user_id = excluded.user_id
       or (public.push_subscriptions.p256dh = excluded.p256dh and public.push_subscriptions.auth = excluded.auth);
  if not found then
    raise exception 'push endpoint registered with other keys' using errcode = '42501';
  end if;
end
$$;

revoke all on function public.claim_push_subscription(text, text, text) from public, anon;
grant execute on function public.claim_push_subscription(text, text, text) to authenticated;
