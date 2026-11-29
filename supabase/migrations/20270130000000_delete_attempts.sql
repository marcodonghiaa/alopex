-- FN-5: delete-account claims an attempt before each password check (5 per 15 minutes), so a
-- stolen session can't guess the password without limit: GoTrue only sees the Edge Function's
-- address, so its own per-IP limit doesn't apply to the caller. Reuses splitwise_attempts and
-- splitwise_attempt (server-only, service role) with a new kind, 'delete'. The new check is a
-- superset of the old one, so every existing row passes it.
alter table public.splitwise_attempts drop constraint if exists splitwise_attempts_kind_check;
alter table public.splitwise_attempts add constraint splitwise_attempts_kind_check
  check (kind in ('sync', 'preview', 'connect', 'statement', 'delete'));
