-- Send from a Gmail "Send mail as" alias of a connected mailbox.
-- mailboxes.send_as: verified aliases read from Gmail, [{ "email": "...", "name": "..." }], refreshed by the app.
-- campaigns.from_email: alias to send from; null = the mailbox's own address.
alter table public.mailboxes add column send_as jsonb not null default '[]'::jsonb;
alter table public.campaigns add column from_email text;
