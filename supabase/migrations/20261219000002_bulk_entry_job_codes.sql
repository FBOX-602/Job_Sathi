-- Migration: bulk job entry — unique job codes + position-specific columns
-- Target Project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Date: 2026-12-19
--
-- SAFETY: strictly additive.
--   * no table/column is dropped, renamed or altered destructively
--   * no existing row is updated or deleted
--   * every new column is nullable → all 62 existing circulars stay exactly
--     as they are (their job_code stays NULL and the admin panel keeps showing
--     the old numeric id for them)
--   * `if not exists` everywhere → running it twice is harmless
--
-- Run once in Supabase → SQL Editor. Until you do, the bulk form still saves
-- positions (job codes are simply omitted) — nothing breaks.

begin;

-- 1) Automatic, permanent, unique job code -----------------------------------
-- Format: JOB-<year>-<0001>, year in Bangladesh time (Asia/Dhaka).
alter table public.job_circulars add column if not exists job_code text;

-- Partial unique index: new codes can never collide; legacy NULLs are ignored.
create unique index if not exists job_circulars_job_code_key
  on public.job_circulars (job_code)
  where job_code is not null;

create sequence if not exists public.job_code_seq start 1 increment 1;

/**
 * Reserve N codes in one round trip.
 * `nextval` is atomic, so two simultaneous "Save All" clicks can never receive
 * the same number; the unique index above is the second line of defence.
 * The sequence is not rolled back on failure — gaps are expected and harmless.
 */
create or replace function public.next_job_codes(p_count integer default 1)
returns text[]
language plpgsql
volatile
as $$
declare
  v_year int := extract(year from (now() at time zone 'Asia/Dhaka'))::int;
  v_out  text[] := '{}';
  i      int;
begin
  for i in 1..greatest(coalesce(p_count, 1), 1) loop
    v_out := array_append(
      v_out,
      format('JOB-%s-%s', v_year, lpad(nextval('public.job_code_seq')::text, 4, '0'))
    );
  end loop;
  return v_out;
end;
$$;

-- Only the server (service role) may reserve codes; the browser must not be
-- able to burn the sequence or probe it.
revoke all on function public.next_job_codes(integer) from public, anon, authenticated;

-- 2) Position-specific fields the current single form never stored ----------
-- The panel's buildDbJobPayload() currently writes '' for vacancies/salary and
-- [] for requirements, so those columns exist but are empty. These additions
-- give each position a real home for the bulk form.
alter table public.job_circulars add column if not exists qualification text;
alter table public.job_circulars add column if not exists qualification_en text;
alter table public.job_circulars add column if not exists experience text;
alter table public.job_circulars add column if not exists experience_en text;
alter table public.job_circulars add column if not exists pdf_url text;

-- 3) Fast lookup for "search by Job ID / id" in the admin panel -------------
create index if not exists job_circulars_job_code_search_idx
  on public.job_circulars (job_code, id desc);

commit;

-- Verification (read-only, safe to run):
--   select count(*)                                        as total,
--          count(*) filter (where job_code is not null)     as with_code,
--          count(*) filter (where job_code is null)         as legacy
--     from public.job_circulars;
--   select public.next_job_codes(3);   -- e.g. {JOB-2026-0001,JOB-2026-0002,JOB-2026-0003}
