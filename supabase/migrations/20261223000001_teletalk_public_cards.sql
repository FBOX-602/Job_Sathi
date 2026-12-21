-- =====================================================================
-- Teletalk → public job cards (one card per government post)
-- Target project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Date: 2026-12-23
--
-- SAFETY: strictly additive.
--   * only `alter table ... add column if not exists` on job_circulars
--   * no column is dropped, renamed, retyped or back-filled
--   * existing manual rows keep source='manual' (the default), so nothing that
--     is already published changes appearance or behaviour
--   * the unique index is partial (external_id is not null), so manual rows —
--     which have no external id — can never collide
-- =====================================================================

begin;

-- Where a row came from, and which Teletalk post it mirrors.
alter table public.job_circulars add column if not exists source text not null default 'manual';
alter table public.job_circulars add column if not exists external_id bigint;
alter table public.job_circulars add column if not exists source_url text not null default '';
alter table public.job_circulars add column if not exists source_label text not null default '';
alter table public.job_circulars add column if not exists imported_at timestamptz not null default now();

-- One card per Teletalk post, forever: a re-import cannot create a duplicate.
create unique index if not exists job_circulars_source_external_idx
  on public.job_circulars (source, external_id)
  where external_id is not null;

create index if not exists job_circulars_source_idx
  on public.job_circulars (source, id desc);

-- Only the server (service role) writes imported rows; reads stay as they were.
-- job_circulars already has RLS enabled by its own migration; no policy change
-- is needed because the panel and the public listing use service/publishable
-- keys exactly as before.

commit;

-- Verification (read-only, safe to run):
--   select source, count(*) from public.job_circulars group by source;
--   select id, job_code, title, org, fee, end_date
--     from public.job_circulars where source = 'teletalk' order by id desc limit 5;
