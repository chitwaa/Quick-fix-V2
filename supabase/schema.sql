-- QuickFix storage. Run this once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
--
-- One small key/value table. The app keeps a small "hot" row (key = 'db': accounts, open jobs, running totals) that is saved
-- with compare-and-set via `ver`, so two simultaneous requests can never silently overwrite each other. Everything that
-- grows over time has its own rows, keyed by prefix: msg:<job>:<time> (chat), led:<owner>:<time>:<id> (wallet history),
-- job:<id> and uj:<person>:<time>:<job> (finished jobs), presence:<technician> (live position), doc:<id> (uploads).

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

-- Optional but recommended once there is real traffic: lets the app's "everything starting with ..." reads (chat for a job,
-- a person's ledger, finished jobs, live positions) use an index instead of scanning the table. The app works without it.
create index if not exists qf_kv_key_prefix on public.qf_kv (key text_pattern_ops);
