-- Health check: count only the bounces that reflect the list or the sender's reputation,
-- and pause early on repeated spam/reputation blocks.
--   Bounce rate (slow down at 2%, pause above 5%) counts every bounce except "server"
--   (the recipient's server failed: not the list's or the sender's fault). Unlabelled bounces count.
--   Spam blocks: pause when this many emails in 7 days were rejected for spam or reputation reasons.
alter table public.settings add column if not exists spam_block_pause_after int not null default 2
  check (spam_block_pause_after >= 1);

create or replace function public.is_spam_block(p_type text, p_reason text) returns boolean
language sql immutable set search_path = '' as $$
  select p_type = 'blocked' and coalesce(p_reason, '') ~* '(spam|reputation|spamhaus|block ?list|blacklist|barracuda|junk)';
$$;

create or replace function public.run_daily_health() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  st public.settings;
  mb public.mailboxes;
  report jsonb := '[]'::jsonb;
  week int;
  base int;
  new_limit int;
  sent7 int; bounces7 int; replies7 int; spam7 int;
  sent28 int; replies28 int;
  last_n_replies int; last_n_count int;
  bounce_pct numeric; reply_pct numeric; reply_pct28 numeric;
  action text;
  reason text;
begin
  select * into st from public.settings where id = 1;
  perform public.housekeeping();

  for mb in select * from public.mailboxes where status <> 'disconnected' order by created_at loop
    week := greatest(0, (current_date - mb.warmup_start_date) / 7);
    base := case when week < coalesce(array_length(st.warmup_schedule, 1), 0)
                 then least(st.warmup_schedule[week + 1], st.max_daily_per_mailbox)
                 else st.max_daily_per_mailbox end;

    select count(*),
           count(*) filter (where bounced_at is not null and coalesce(bounce_type, 'other') <> 'server'),
           count(replied_at),
           count(*) filter (where bounced_at is not null and public.is_spam_block(bounce_type, bounce_reason))
      into sent7, bounces7, replies7, spam7
      from public.sends where mailbox_id = mb.id and sent_at >= now() - interval '7 days';
    select count(*), count(replied_at) into sent28, replies28
      from public.sends where mailbox_id = mb.id and sent_at >= now() - interval '28 days';
    select count(*), count(replied_at) into last_n_count, last_n_replies
      from (select replied_at from public.sends
             where mailbox_id = mb.id and sent_at is not null
             order by sent_at desc limit st.zero_reply_pause_after) x;

    bounce_pct := case when sent7 > 0 then round(100.0 * bounces7 / sent7, 1) else 0 end;
    reply_pct := case when sent7 > 0 then round(100.0 * replies7 / sent7, 1) else 0 end;
    reply_pct28 := case when sent28 > 0 then round(100.0 * replies28 / sent28, 1) else 0 end;

    action := 'normal';
    reason := null;
    new_limit := base;

    if mb.status = 'paused' then
      action := 'still_paused';
      reason := mb.pause_reason;
    elsif spam7 >= st.spam_block_pause_after then
      action := 'paused';
      reason := format('%s emails rejected as spam or for sender reputation in the last 7 days', spam7);
    elsif sent7 >= st.min_sample_for_rules and bounce_pct > st.bounce_pause_pct then
      action := 'paused';
      reason := format('Bounce rate %s%% over the last 7 days (limit %s%%)', bounce_pct, st.bounce_pause_pct);
    elsif last_n_count >= st.zero_reply_pause_after and last_n_replies = 0 then
      action := 'paused';
      reason := format('No replies in the last %s emails', st.zero_reply_pause_after);
    elsif sent7 >= st.min_sample_for_rules and bounce_pct >= st.bounce_slow_pct then
      action := 'slowed';
      new_limit := greatest(1, base / 2);
      reason := format('Bounce rate %s%% over the last 7 days', bounce_pct);
    elsif sent7 >= st.min_sample_for_rules and sent28 >= 2 * st.min_sample_for_rules and reply_pct28 > 0
          and reply_pct < reply_pct28 * st.reply_drop_ratio then
      action := 'slowed';
      new_limit := greatest(1, base / 2);
      reason := format('Reply rate dropped to %s%% (4-week average %s%%)', reply_pct, reply_pct28);
    end if;

    if action = 'paused' then
      update public.mailboxes set status = 'paused', pause_reason = reason,
             current_daily_limit = new_limit, last_health_check_at = now() where id = mb.id;
    else
      update public.mailboxes set current_daily_limit = new_limit, last_health_check_at = now() where id = mb.id;
    end if;

    report := report || jsonb_build_object(
      'mailbox_id', mb.id, 'email', mb.email, 'action', action, 'reason', reason,
      'warmup_week', week + 1, 'limit', coalesce(mb.daily_limit_override, new_limit),
      'override', mb.daily_limit_override,
      'sent7', sent7, 'bounces7', bounces7, 'replies7', replies7, 'spam_blocks7', spam7,
      'bounce_pct', bounce_pct, 'reply_pct', reply_pct, 'reply_pct28', reply_pct28);
  end loop;

  return jsonb_build_object('mailboxes', report, 'queued',
    (select count(*) from public.sends where status = 'queued'));
end $$;
revoke execute on function public.is_spam_block(text, text) from public, anon, authenticated;
