-- Migration: Security hardening (order integrity, promo redemption, admin auth, audit, column grants)
-- Target Project: your Supabase project (not yet applied)
--
-- SAFETY
--   * Additive only: no table, row, or column is dropped or rewritten.
--   * Every statement is idempotent (IF NOT EXISTS / OR REPLACE).
--   * The unique transaction-id index is created conditionally: if historical
--     duplicates exist it is skipped with a NOTICE instead of failing the run.
--   * No customer data is modified by this migration.
--
-- ROLLBACK (manual, only if required)
--   drop function if exists public.redeem_promo_code(text, text, uuid, integer);
--   drop function if exists public.release_promo_redemption(text);
--   drop function if exists public.next_client_code();
--   drop function if exists public.next_application_code();
--   drop table if exists public.promo_redemptions;
--   drop table if exists public.credential_access_logs;
--   drop table if exists public.admin_users;
--   drop index if exists public.payment_orders_user_idempotency_key;
--   drop index if exists public.payment_orders_guest_idempotency_key;
--   drop index if exists public.payment_orders_trx_unique;
--   alter table public.payment_orders drop column if exists idempotency_key;
--   alter table public.profiles drop column if exists consent_at;
--   alter table public.profiles drop column if exists consent_policy_version;
--   alter table public.service_reviews alter column is_approved set default true;
--   -- then re-grant whole-table SELECT if you need the old (wider) access:
--   grant select on public.job_circulars to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. Profile consent tracking (privacy policy acceptance)
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists consent_at timestamptz,
  add column if not exists consent_policy_version text not null default '';

comment on column public.profiles.consent_at is
  'Timestamp when the customer accepted the privacy policy / terms. NULL = not recorded.';

-- ---------------------------------------------------------------------------
-- 2. Order integrity: idempotency keys + duplicate transaction ids
-- ---------------------------------------------------------------------------
alter table public.payment_orders
  add column if not exists idempotency_key text;

create unique index if not exists payment_orders_user_idempotency_key
  on public.payment_orders (user_id, idempotency_key)
  where idempotency_key is not null and user_id is not null;

create unique index if not exists payment_orders_guest_idempotency_key
  on public.payment_orders (idempotency_key)
  where idempotency_key is not null and user_id is null;

-- Duplicate TrxID protection. Normalisation matches lib/validation.js
-- (uppercase, strip everything except A-Z0-9).
do $$
declare
  duplicate_groups integer;
begin
  select count(*) into duplicate_groups
  from (
    select upper(regexp_replace(trx_id, '[^A-Za-z0-9]', '', 'g')) as normalized
    from public.payment_orders
    where payment_status <> 'Rejected'
    group by 1
    having count(*) > 1
  ) duplicates;

  if duplicate_groups > 0 then
    raise notice
      'Skipped payment_orders_trx_unique: % duplicate transaction-id group(s) exist. Resolve them, then re-run: create unique index payment_orders_trx_unique on public.payment_orders (upper(regexp_replace(trx_id, ''[^A-Za-z0-9]'', '''', ''g''))) where payment_status <> ''Rejected'';',
      duplicate_groups;
  else
    create unique index if not exists payment_orders_trx_unique
      on public.payment_orders (upper(regexp_replace(trx_id, '[^A-Za-z0-9]', '', 'g')))
      where payment_status <> 'Rejected';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Promo redemptions: counted per verified order, per user, atomically
-- ---------------------------------------------------------------------------
create table if not exists public.promo_redemptions (
  id uuid primary key default gen_random_uuid(),
  promo_id bigint not null references public.promo_codes (id) on delete cascade,
  order_id text not null references public.payment_orders (order_id) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  discount_amount integer not null default 0 check (discount_amount >= 0),
  subtotal integer not null default 0 check (subtotal >= 0),
  status text not null default 'reserved' check (status in ('reserved', 'confirmed', 'released')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists promo_redemptions_order_uidx
  on public.promo_redemptions (order_id);

-- One active redemption per promo per authenticated user.
create unique index if not exists promo_redemptions_promo_user_uidx
  on public.promo_redemptions (promo_id, user_id)
  where status <> 'released' and user_id is not null;

create index if not exists promo_redemptions_promo_idx
  on public.promo_redemptions (promo_id, status);

drop trigger if exists promo_redemptions_touch_updated_at on public.promo_redemptions;
create trigger promo_redemptions_touch_updated_at
  before update on public.promo_redemptions
  for each row execute function private.touch_updated_at();

alter table public.promo_redemptions enable row level security;

-- ---------------------------------------------------------------------------
-- 4. Admin allowlist (service-role only; no RLS policies on purpose)
-- ---------------------------------------------------------------------------
create table if not exists public.admin_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null default '',
  role text not null default 'admin' check (role in ('admin', 'owner')),
  created_at timestamptz not null default now()
);

alter table public.admin_users enable row level security;

comment on table public.admin_users is
  'Server-side admin allowlist. Populate manually (service role) — e.g.
   insert into public.admin_users (user_id, email) select id, email from auth.users where email = ''you@example.com'';';

-- ---------------------------------------------------------------------------
-- 5. Credential access audit trail (service-role only)
-- ---------------------------------------------------------------------------
create table if not exists public.credential_access_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  application_id uuid,
  action text not null default 'reveal',
  success boolean not null default true,
  ip_address text not null default '',
  user_agent text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists credential_access_logs_user_idx
  on public.credential_access_logs (user_id, created_at desc);

alter table public.credential_access_logs enable row level security;

-- ---------------------------------------------------------------------------
-- 6. Reviews require moderation before they are published
-- ---------------------------------------------------------------------------
alter table public.service_reviews
  alter column is_approved set default false;

-- ---------------------------------------------------------------------------
-- 7. Atomic promo redemption + release helpers
-- ---------------------------------------------------------------------------
create or replace function public.redeem_promo_code(
  p_code text,
  p_order_id text,
  p_user_id uuid,
  p_subtotal integer
)
returns table (status text, discount_amount integer, final_amount integer, redemption_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_promo public.promo_codes%rowtype;
  v_discount integer := 0;
  v_final integer := 0;
  v_redemption_id uuid;
  v_updated integer;
begin
  select * into v_promo
  from public.promo_codes
  where upper(trim(code)) = upper(trim(p_code));

  if not found then
    return query select 'invalid'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  if not v_promo.is_active then
    return query select 'inactive'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  if v_promo.expires_at is not null and v_promo.expires_at <= now() then
    return query select 'expired'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  if p_subtotal < coalesce(v_promo.min_order_amount, 0) then
    return query select 'min_amount'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  -- One active redemption per user (guests are limited by usage_limit only).
  if p_user_id is not null and exists (
    select 1 from public.promo_redemptions r
    where r.promo_id = v_promo.id and r.user_id = p_user_id and r.status <> 'released'
  ) then
    return query select 'already_redeemed'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  -- Atomic usage check + increment: single statement, so concurrent requests
  -- cannot overrun usage_limit.
  update public.promo_codes
     set used_count = used_count + 1
   where id = v_promo.id
     and (usage_limit is null or used_count < usage_limit)
  returning used_count into v_updated;

  if v_updated is null then
    return query select 'exhausted'::text, 0, p_subtotal, null::uuid;
    return;
  end if;

  if v_promo.discount_type = 'percent' then
    v_discount := round((p_subtotal * least(100, greatest(1, coalesce(v_promo.discount_value, 0))))::numeric / 100)::integer;
    if coalesce(v_promo.max_discount, 0) > 0 then
      v_discount := least(v_discount, v_promo.max_discount);
    end if;
  else
    v_discount := greatest(0, coalesce(v_promo.discount_value, 0));
  end if;

  -- Always keep at least ৳1 payable.
  if p_subtotal > 1 then
    v_discount := least(v_discount, p_subtotal - 1);
  else
    v_discount := 0;
  end if;

  v_final := greatest(1, p_subtotal - v_discount);

  insert into public.promo_redemptions (promo_id, order_id, user_id, discount_amount, subtotal, status)
  values (v_promo.id, p_order_id, p_user_id, v_discount, p_subtotal, 'reserved')
  on conflict (order_id) do update set discount_amount = excluded.discount_amount
  returning id into v_redemption_id;

  return query select 'ok'::text, v_discount, v_final, v_redemption_id;
end;
$$;

revoke all on function public.redeem_promo_code(text, text, uuid, integer) from public, anon, authenticated;
grant execute on function public.redeem_promo_code(text, text, uuid, integer) to service_role;

create or replace function public.release_promo_redemption(p_order_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.promo_redemptions%rowtype;
begin
  select * into v_row
  from public.promo_redemptions
  where order_id = p_order_id and status = 'reserved'
  for update;

  if not found then
    return false;
  end if;

  update public.promo_redemptions set status = 'released' where id = v_row.id;
  update public.promo_codes
     set used_count = greatest(0, used_count - 1)
   where id = v_row.promo_id;

  return true;
end;
$$;

revoke all on function public.release_promo_redemption(text) from public, anon, authenticated;
grant execute on function public.release_promo_redemption(text) to service_role;

-- ---------------------------------------------------------------------------
-- 8. Sequence helpers (replace timestamp/random code generation)
-- ---------------------------------------------------------------------------
create or replace function public.next_client_code()
returns text
language sql
security definer
set search_path = public, private, pg_temp
as $$
  select 'CLIENT-' || lpad(nextval('private.client_code_seq')::text, 4, '0');
$$;

revoke all on function public.next_client_code() from public, anon, authenticated;
grant execute on function public.next_client_code() to service_role;

create sequence if not exists private.application_code_seq start with 1 increment by 1;

create or replace function public.next_application_code()
returns integer
language sql
security definer
set search_path = public, private, pg_temp
as $$
  select nextval('private.application_code_seq')::integer;
$$;

revoke all on function public.next_application_code() from public, anon, authenticated;
grant execute on function public.next_application_code() to service_role;

-- ---------------------------------------------------------------------------
-- 9. Column-level grants: hide business-sensitive columns from public roles
--    (official_url is deliberately NOT granted — the API withholds it.)
-- ---------------------------------------------------------------------------
revoke select on public.job_circulars from anon, authenticated;
grant select (
  id, org, org_en, short_name, short_en, title, title_en, ministry, ministry_en,
  category, vacancies, vacancies_en, grade, grade_en, salary, salary_en,
  start_date, start_en, end_date, end_en, deadline, deadline_en,
  status, fee, description, description_en, requirements, requirements_en,
  duties, duties_en, is_active, created_at, updated_at
) on public.job_circulars to anon, authenticated;

-- Reviews: never expose user_id (auth identifiers) to anonymous readers.
revoke select on public.service_reviews from anon, authenticated;
grant select (
  id, order_id, service_id, customer_name, rating, comment, admin_reply,
  is_approved, created_at, updated_at
) on public.service_reviews to anon, authenticated;
grant select (user_id) on public.service_reviews to authenticated;

-- ---------------------------------------------------------------------------
-- 10. Documentation of expected admin workflow
-- ---------------------------------------------------------------------------
comment on table public.admin_activity_logs is
  'Audit trail written by the server on every privileged change (order status, review moderation, sheet sync).';
comment on table public.credential_access_logs is
  'Audit trail for credential-vault reveals: token issuance, success, expiry and failures.';
