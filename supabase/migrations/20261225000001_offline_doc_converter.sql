-- Migration: Additive Offline Smart Document Converter tables
-- Safety: Strictly additive & idempotent. Does NOT alter or drop existing profiles, client_documents, job_circulars, or payment_orders.

create table if not exists public.document_import_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'uploaded' check (status in (
    'uploaded',
    'processing',
    'review_required',
    'confirmed',
    'completed',
    'failed'
  )),
  source_doc_count integer not null default 0 check (source_doc_count >= 0),
  conflicts jsonb not null default '[]'::jsonb,
  error_message text not null default '',
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists document_import_sessions_user_created_idx
  on public.document_import_sessions (user_id, created_at desc);

create table if not exists public.document_extractions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.document_import_sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  document_id uuid references public.client_documents (id) on delete set null,
  file_name text not null default '',
  doc_type text not null default '',
  detected_category text not null default 'other',
  mime_type text not null default '',
  checksum text not null default '',
  extraction_method text not null default '',
  extracted_text text not null default '',
  extracted_data jsonb not null default '{}'::jsonb,
  approved_data jsonb not null default '{}'::jsonb,
  parser_version text not null default '1.0.0',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists document_extractions_session_idx
  on public.document_extractions (session_id, created_at asc);

create index if not exists document_extractions_user_checksum_idx
  on public.document_extractions (user_id, checksum);

drop trigger if exists document_import_sessions_touch_updated_at on public.document_import_sessions;
create trigger document_import_sessions_touch_updated_at
  before update on public.document_import_sessions
  for each row execute function private.touch_updated_at();

drop trigger if exists document_extractions_touch_updated_at on public.document_extractions;
create trigger document_extractions_touch_updated_at
  before update on public.document_extractions
  for each row execute function private.touch_updated_at();

alter table public.document_import_sessions enable row level security;
alter table public.document_extractions enable row level security;

drop policy if exists "Users can view own import sessions" on public.document_import_sessions;
create policy "Users can view own import sessions"
  on public.document_import_sessions
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can view own document extractions" on public.document_extractions;
create policy "Users can view own document extractions"
  on public.document_extractions
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.document_import_sessions to authenticated;
grant select on public.document_extractions to authenticated;
