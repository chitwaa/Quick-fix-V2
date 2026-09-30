-- QuickFix storage. Run this once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
--
-- One small key/value table. The app keeps its whole state as a single versioned row (key = 'db') plus one row
-- per uploaded verification document (key = 'doc:<id>'). `ver` powers compare-and-set writes, so two
-- simultaneous requests can never silently overwrite each other.

create table if not exists public.qf_kv (
  key         text primary key,
  value       text not null,
  ver         bigint not null default 0,
  updated_at  timestamptz not null default now()
);

-- Only the server (service_role key, which bypasses RLS) may touch this table.
-- Turning RLS on with no policies and revoking public grants keeps IDs and documents private
-- even though the project's anon key is public.
alter table public.qf_kv enable row level security;
revoke all on public.qf_kv from anon, authenticated;
