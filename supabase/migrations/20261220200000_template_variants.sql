-- A/B test variants.
--   templates.variants: extra versions of the email, [{ "subject": "...", "html": "...", "text_body": "..." }].
--     The template's own subject/html/text_body is variant A (index 0); variants[0] is B (index 1), and so on.
--   sends.variant: which version an email went out as (0 = A). Picked at send time, at random among the
--     versions that have gone out least so far in the campaign, so the split stays even.
--   campaign_variant_stats: the campaign numbers split by variant.
alter table public.templates add column if not exists variants jsonb not null default '[]'::jsonb
  check (jsonb_typeof(variants) = 'array');
alter table public.sends add column if not exists variant smallint;

create index if not exists sends_campaign_variant_idx on public.sends (campaign_id, variant);

create or replace view public.campaign_variant_stats with (security_invoker = true) as
select s.campaign_id,
       s.variant,
       count(*) filter (where s.status = 'sent') as sent,
       count(s.replied_at) as replies,
       count(s.bounced_at) as bounces,
       count(s.opened_at) as opens,
       count(s.clicked_at) as clicks,
       count(s.unsubscribed_at) as unsubscribes
from public.sends s
where s.variant is not null
group by s.campaign_id, s.variant;
