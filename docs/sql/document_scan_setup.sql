-- =====================================================================
-- ONE-PASTE SETUP: document → form pipeline (browser OCR)
-- Supabase project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Where to run: Dashboard → SQL Editor → New query → paste all → Run
--
-- এই ফাইলটা একবার চালালেই যথেষ্ট। দুইবার চালালেও কোনো ক্ষতি হবে না।
--
-- এতে যা আছে:
--   1) document_import_sessions  — একবার স্ক্যান = এক রেকর্ড
--   2) document_extractions      — প্রতি ডকুমেন্টের টেক্সট + ফিল্ড
--   3) উপরের দুটো টেবিলে নতুন কলাম (স্লট/ডকুমেন্ট লিংক, কনফিডেন্স, সোর্স)
--
-- নিরাপত্তা: শুধু `create ... if not exists` আর `add column if not exists`।
--    কোনো টেবিল/রো/কলাম মোছা, রিনেম বা রিশেপ নেই। ছবি কোথাও সেভ হয় না।
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1) Import sessions — one scan / review flow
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

-- ---------------------------------------------------------------------
-- 2) Per-document extractions — text + fields only, never the image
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

-- ---------------------------------------------------------------------
-- 3) NEW: one scan can cover many slots / many documents
-- ---------------------------------------------------------------------
alter table public.document_import_sessions
  add column if not exists source text not null default 'browser_ocr',
  add column if not exists slot_keys text[] not null default '{}'::text[],
  add column if not exists applied_keys text[] not null default '{}'::text[],
  add column if not exists client_document_ids uuid[] not null default '{}'::uuid[];

alter table public.document_extractions
  add column if not exists slot_key text,
  add column if not exists client_document_id uuid,
  add column if not exists character_count integer not null default 0,
  add column if not exists confidence numeric(4,3),
  add column if not exists source text not null default 'browser_ocr';

-- ---------------------------------------------------------------------
-- 3b) পুরনো টেবিলে বাকি কলামগুলোও যোগ করা
--     (`create table if not exists` আগে থেকে থাকা টেবিল বদলায় না, তাই কোনো
--      কলাম বাদ পড়ে থাকলে এখানেই পূরণ হয়। আবার চালালেও ক্ষতি নেই।)
-- ---------------------------------------------------------------------
alter table public.document_import_sessions
  add column if not exists status text not null default 'review_required',
  add column if not exists draft jsonb not null default '{}'::jsonb,
  add column if not exists approved jsonb not null default '{}'::jsonb,
  add column if not exists applied_fields jsonb not null default '[]'::jsonb,
  add column if not exists document_count integer not null default 0,
  add column if not exists parser_version text not null default '',
  add column if not exists confirmed_at timestamptz,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

alter table public.document_extractions
  add column if not exists session_id uuid,
  add column if not exists user_id uuid,
  add column if not exists file_name text not null default '',
  add column if not exists mime_type text not null default '',
  add column if not exists file_size bigint not null default 0,
  add column if not exists checksum text not null default '',
  add column if not exists doc_type text not null default 'other',
  add column if not exists engine text not null default '',
  add column if not exists status text not null default 'processed',
  add column if not exists extracted_text text not null default '',
  add column if not exists extracted_data jsonb not null default '{}'::jsonb,
  add column if not exists created_at timestamptz not null default now();

-- ---------------------------------------------------------------------
-- 4) Constraints (guarded: safe to re-run)
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_import_sessions'::regclass
       and conname = 'document_import_sessions_source_check'
  ) then
    alter table public.document_import_sessions
      add constraint document_import_sessions_source_check
      check (source in ('browser_ocr', 'server_ocr'));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_extractions'::regclass
       and conname = 'document_extractions_client_document_fk'
  ) then
    -- আপলোড মুছে গেলেও অডিট টেক্সট থেকে যাবে (শুধু লিংক null হবে)
    alter table public.document_extractions
      add constraint document_extractions_client_document_fk
      foreign key (client_document_id)
      references public.client_documents (id)
      on delete set null;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_extractions'::regclass
       and conname = 'document_extractions_source_check'
  ) then
    alter table public.document_extractions
      add constraint document_extractions_source_check
      check (source in ('browser_ocr', 'server_ocr'));
  end if;
end $$;

create index if not exists document_extractions_slot_idx
  on public.document_extractions (user_id, slot_key);

create index if not exists document_extractions_document_idx
  on public.document_extractions (client_document_id);

-- ---------------------------------------------------------------------
-- 5) Row level security (own rows only; server uses the service role)
-- ---------------------------------------------------------------------
alter table public.document_import_sessions enable row level security;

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
-- চালানোর পর যাচাই (read-only — আবার চালালেও নিরাপদ):
--
--   select table_name, column_name, data_type, is_nullable
--     from information_schema.columns
--    where table_schema = 'public'
--      and table_name in ('document_import_sessions', 'document_extractions')
--    order by table_name, ordinal_position;
--
-- সফল হলে document_import_sessions-এ দেখা যাবে:
--   source, slot_keys, applied_keys, client_document_ids
-- আর document_extractions-এ:
--   slot_key, client_document_id, character_count, confidence, source
-- =====================================================================
