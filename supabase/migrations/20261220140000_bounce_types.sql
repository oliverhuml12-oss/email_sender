-- Bounce types, so "address doesn't exist" can be told apart from "blocked as spam".
--   invalid        the address doesn't exist (5.1.1 user unknown) or isn't a real address
--   no_mailserver  the domain doesn't exist or takes no email (also found before sending, by a DNS check)
--   mailbox        the mailbox exists but is full, disabled or inactive
--   blocked        rejected by a spam filter or policy (5.7.x)
--   server         the receiving server failed or is misconfigured
--   other          anything else
alter table public.sends add column bounce_type text
  check (bounce_type in ('invalid', 'no_mailserver', 'mailbox', 'blocked', 'server', 'other'));
alter table public.sends add column bounce_reason text;
alter table public.contacts add column bounce_type text
  check (bounce_type in ('invalid', 'no_mailserver', 'mailbox', 'blocked', 'server', 'other'));
create index sends_bounce_type_idx on public.sends (campaign_id, bounce_type) where bounce_type is not null;
