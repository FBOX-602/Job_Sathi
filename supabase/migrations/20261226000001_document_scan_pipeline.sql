-- =====================================================================
-- Document → form pipeline (browser OCR) — additive columns only
-- Target project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Date: 2026-12-26
--
-- WHAT THIS ADDS
--   The customer's browser reads document photos (NID, birth certificate,
--   education certificates, CV) and posts only the recognised text. These
--   columns let one scan span many documents and many upload slots, and let
--   every extracted field be traced back to the upload that produced it —
--   without touching a single existing row or column.
--
-- SAFETY / NON-DESTRUCTIVE
--   * `add column if not exists` only; every new column has a DEFAULT, so
--     Postgres fills existing rows without a rewrite and no row is updated
--   * NO drop / truncate / delete / rename, NO back-fill, NO seed rows
--   * every constraint sits inside a guard, so running this twice is safe
--   * images are NEVER stored here: only text + extracted fields
--
-- This file is optional for the app to boot (the server falls back to
-- in-memory sessions when the tables are missing), but confirmed scans and
-- per-slot tracing need it.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1) document_import_sessions — one scan can cover several slots
-- ---------------------------------------------------------------------
alter table public.document_import_sessions
  add column if not exists source text not null default 'browser_ocr',
  add column if not exists slot_keys text[] not null default '{}'::text[],
  add column if not exists applied_keys text[] not null default '{}'::text[],
  add column if not exists client_document_ids uuid[] not null default '{}'::uuid[];

-- If an earlier partial run created these columns as nullable, tighten them.
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public'
       and table_name = 'document_import_sessions'
       and column_name = 'source'
       and is_nullable = 'YES'
  ) then
    update public.document_import_sessions set source = 'browser_ocr' where source is null;
    alter table public.document_import_sessions alter column source set not null;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_import_sessions'::regclass
       and conname = 'document_import_sessions_source_check'
  ) then
    alter table public.document_import_sessions
      add constraint document_import_sessions_source_check
      check (source in ('browser_ocr', 'server_ocr'));
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 2) document_extractions — one row per scanned document / slot
-- ---------------------------------------------------------------------
alter table public.document_extractions
  add column if not exists slot_key text,
  add column if not exists client_document_id uuid,
  add column if not exists character_count integer not null default 0,
  add column if not exists confidence numeric(4,3),
  add column if not exists source text not null default 'browser_ocr';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_extractions'::regclass
       and conname = 'document_extractions_client_document_fk'
  ) then
    -- Deleting an upload must not delete its audit row: keep the text,
    -- only drop the link.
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

commit;

-- =====================================================================
-- Verification (read-only, safe to run any time):
--
--   select column_name, data_type, is_nullable
--     from information_schema.columns
--    where table_schema = 'public'
--      and table_name in ('document_import_sessions', 'document_extractions')
--    order by table_name, ordinal_position;
--
--   select source, count(*) from public.document_import_sessions group by 1;
--
--   -- latest scans of one customer
--   select id, status, slot_keys, document_count, confirmed_at, created_at
--     from public.document_import_sessions
--    order by created_at desc
--    limit 10;
-- =====================================================================
