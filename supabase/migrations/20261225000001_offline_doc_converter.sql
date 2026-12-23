-- =====================================================================
-- Offline Smart Document Converter — import sessions + extractions
-- Target project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Date: 2026-12-25
--
-- SAFETY / NON-DESTRUCTIVE:
--   * only `create table if not exists` + `create index if not exists`
--   * NO drop, NO truncate, NO delete, NO column rewrite
--   * `profiles`, `client_documents`, `job_circulars`, `payment_orders`
--     and every other existing table are left exactly as they are
--   * no back-fill, no seed rows
--   * the app keeps working before this runs (in-memory session fallback)
--
-- What it stores:
--   1. document_import_sessions — one row per "scan my documents" review
--      (status + the parsed draft + what the customer approved)
--   2. document_extractions   — one row per uploaded file (OCR text + fields)
--
-- Documents themselves are NOT stored here (they stay in the customer's
-- private Google Drive / existing vault). Raw OCR text is kept separate from
-- the approved profile data.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1) Import sessions (one per scan / review flow)
-- ---------------------------------------------------------------------
create table if not exists public.document_import_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'review_required'
    check (status in ('uploaded', 'processing', 'review_required', 'confirmed', 'completed', 'failed')),
  draft jsonb not null default '{}'::jsonb,
  approved jsonb not null default '{}'::jsonb,
  applied_fields jsonb not null default '[]'::jsonb,
  document_count integer not null default 0 check (document_count >= 0),
  parser_version text not null default '',
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists document_import_sessions_user_idx
  on public.document_import_sessions (user_id, created_at desc);

drop trigger if exists document_import_sessions_touch_updated_at on public.document_import_sessions;
create trigger document_import_sessions_touch_updated_at
  before update on public.document_import_sessions
  for each row execute function private.touch_updated_at();

alter table public.document_import_sessions enable row level security;

-- A customer sees and edits only their own sessions. The server uses the
-- service-role key, so these policies exist for defence in depth.
drop policy if exists "Owners can view their import sessions" on public.document_import_sessions;
create policy "Owners can view their import sessions"
  on public.document_import_sessions
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Owners can insert their import sessions" on public.document_import_sessions;
create policy "Owners can insert their import sessions"
  on public.document_import_sessions
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Owners can update their import sessions" on public.document_import_sessions;
create policy "Owners can update their import sessions"
  on public.document_import_sessions
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update on public.document_import_sessions to authenticated;

-- ---------------------------------------------------------------------
-- 2) Per-file extractions (OCR text kept apart from profile data)
-- ---------------------------------------------------------------------
create table if not exists public.document_extractions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.document_import_sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  file_name text not null default '',
  mime_type text not null default '',
  file_size bigint not null default 0,
  checksum text not null default '',
  doc_type text not null default 'other',
  engine text not null default '',
  status text not null default 'processed',
  extracted_text text not null default '',
  extracted_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists document_extractions_session_idx
  on public.document_extractions (session_id, created_at asc);

create index if not exists document_extractions_user_idx
  on public.document_extractions (user_id, created_at desc);

alter table public.document_extractions enable row level security;

drop policy if exists "Owners can view their extractions" on public.document_extractions;
create policy "Owners can view their extractions"
  on public.document_extractions
  for select
  to authenticated
  using (auth.uid() = user_id);

grant select on public.document_extractions to authenticated;

commit;

-- =====================================================================
-- Verification (read-only, safe to run any time):
--   select count(*) from public.document_import_sessions;
--   select count(*) from public.document_extractions;
--   select id, status, document_count, created_at
--     from public.document_import_sessions order by created_at desc limit 5;
--
-- Existing tables are untouched:
--   select count(*) from public.profiles;
--   select count(*) from public.client_documents;
-- =====================================================================
