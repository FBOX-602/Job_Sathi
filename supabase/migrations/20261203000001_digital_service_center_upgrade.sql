-- Migration: Digital Service Center Upgrade (Multi-Application Tracking, Encrypted Delivery, Service Requests, Notifications, Reviews & Sync Logs)
-- Target Project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Backward-compatible & non-destructive: extends existing tables and adds new RLS-protected entities.

create sequence if not exists private.application_code_seq start with 1 increment by 1;

-- 1. Extend existing service_packages with Digital Service Center metadata
alter table public.service_packages
  add column if not exists category text not null default 'govt_jobs',
  add column if not exists delivery_time text not null default '২৪–৪৮ ঘণ্টা',
  add column if not exists delivery_time_en text not null default '24–48 Hours',
  add column if not exists instructions_bn text not null default '',
  add column if not exists instructions_en text not null default '',
  add column if not exists required_fields jsonb not null default '[]'::jsonb,
  add column if not exists required_docs jsonb not null default '[]'::jsonb,
  add column if not exists is_available boolean not null default true;

-- 2. Extend existing payment_orders (preserving existing Google Sheets + Work/Verify compatibility)
alter table public.payment_orders
  add column if not exists order_type text not null default 'job_bundle',
  add column if not exists service_id bigint references public.service_packages (id) on delete set null,
  add column if not exists service_request_data jsonb not null default '{}'::jsonb,
  add column if not exists expected_delivery_date date,
  add column if not exists customer_visible_update text not null default '',
  add column if not exists sheet_sync_status text not null default 'pending',
  add column if not exists sheet_synced_at timestamptz,
  add column if not exists updated_by text not null default '';

do $$
declare
  c_name text;
begin
  select conname into c_name
  from pg_constraint
  where conrelid = 'public.payment_orders'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) like '%work_status%';

  if c_name is not null then
    execute format('alter table public.payment_orders drop constraint %I', c_name);
  end if;
end $$;

alter table public.payment_orders
  drop constraint if exists payment_orders_work_status_check;

alter table public.payment_orders
  add constraint payment_orders_work_status_check
  check (work_status in (
    'Pending',
    'In Progress',
    'Completed',
    'Rejected',
    'Awaiting Payment',
    'Payment Confirmed',
    'Order Received',
    'Under Review',
    'Processing',
    'Waiting for Customer',
    'Cancelled',
    'Refunded'
  ));

alter table public.payment_orders
  drop constraint if exists payment_orders_order_type_check;

alter table public.payment_orders
  add constraint payment_orders_order_type_check
  check (order_type in ('job_bundle', 'digital_service'));

-- 3. Extend existing client_documents to link confirmation/deliverable files to orders & applications
alter table public.client_documents
  add column if not exists order_id text,
  add column if not exists application_id uuid,
  add column if not exists uploaded_by text not null default 'client',
  add column if not exists doc_category text not null default 'profile';

alter table public.client_documents
  drop constraint if exists client_documents_uploaded_by_check;

alter table public.client_documents
  add constraint client_documents_uploaded_by_check
  check (uploaded_by in ('client', 'admin'));

alter table public.client_documents
  drop constraint if exists client_documents_doc_category_check;

alter table public.client_documents
  add constraint client_documents_doc_category_check
  check (doc_category in ('profile', 'service_request', 'confirmation', 'deliverable'));

-- 4. Individual Job Application Tracking Table (N applications per parent order)
create table if not exists public.job_applications (
  id uuid primary key default gen_random_uuid(),
  app_code text unique not null,
  order_id text not null references public.payment_orders (order_id) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  client_code text not null default '',
  circular_id bigint references public.job_circulars (id) on delete set null,
  job_title text not null,
  job_title_en text not null default '',
  organization_name text not null default '',
  organization_name_en text not null default '',
  portal_url text not null default '',
  deadline text not null default '',
  fee integer not null default 0 check (fee >= 0),
  status text not null default 'Order Received' check (status in (
    'Order Received',
    'Information Verification',
    'Documents Under Review',
    'Application Processing',
    'Application Submitted',
    'Credentials / Confirmation Ready',
    'Completed',
    'On Hold',
    'Action Required',
    'Rejected / Unable to Process',
    'Cancelled'
  )),
  admin_note text not null default '',
  customer_note text not null default '',
  expected_delivery_date date,
  submitted_at timestamptz,
  completed_at timestamptz,
  assigned_admin text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists job_applications_order_id_idx on public.job_applications (order_id, created_at asc);
create index if not exists job_applications_user_id_idx on public.job_applications (user_id, created_at desc);

drop trigger if exists job_applications_touch_updated_at on public.job_applications;
create trigger job_applications_touch_updated_at
  before update on public.job_applications
  for each row execute function private.touch_updated_at();

alter table public.job_applications enable row level security;

drop policy if exists "Users can view own job applications" on public.job_applications;
create policy "Users can view own job applications"
  on public.job_applications
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.job_applications to authenticated;

-- 5. Application Chronological Status Timeline
create table if not exists public.application_status_history (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.job_applications (id) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  old_status text not null default '',
  new_status text not null,
  note text not null default '',
  is_customer_visible boolean not null default true,
  changed_by text not null default 'system',
  created_at timestamptz not null default now()
);

create index if not exists application_status_history_app_idx
  on public.application_status_history (application_id, created_at asc);

alter table public.application_status_history enable row level security;

drop policy if exists "Users can view own visible application history" on public.application_status_history;
create policy "Users can view own visible application history"
  on public.application_status_history
  for select
  to authenticated
  using (is_customer_visible = true and (select auth.uid()) = user_id);

grant select on public.application_status_history to authenticated;

-- 6. Application Delivery Table (AES-256-GCM Encrypted PIN & Password — no public direct select policy!)
create table if not exists public.application_deliveries (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null unique references public.job_applications (id) on delete cascade,
  order_id text not null,
  user_id uuid references auth.users (id) on delete set null,
  final_status text not null default 'Completed',
  portal_url text not null default '',
  app_user_id text not null default '',
  pin_encrypted text not null default '',
  password_encrypted text not null default '',
  has_pin boolean not null default false,
  has_password boolean not null default false,
  tracking_number text not null default '',
  payment_ref text not null default '',
  submitted_date date,
  instructions text not null default '',
  confirmation_doc_id uuid references public.client_documents (id) on delete set null,
  extra_info text not null default '',
  delivered_by text not null default '',
  delivered_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists application_deliveries_user_idx
  on public.application_deliveries (user_id, delivered_at desc);

drop trigger if exists application_deliveries_touch_updated_at on public.application_deliveries;
create trigger application_deliveries_touch_updated_at
  before update on public.application_deliveries
  for each row execute function private.touch_updated_at();

alter table public.application_deliveries enable row level security;
-- Intentionally NO anon/authenticated SELECT policy on application_deliveries so encrypted PIN/password hashes never leak via PostgREST.

-- 7. In-Dashboard Notifications (Never stores PIN or Password)
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  order_id text not null default '',
  application_id uuid references public.job_applications (id) on delete cascade,
  title text not null,
  message text not null,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists notifications_user_idx
  on public.notifications (user_id, is_read, created_at desc);

alter table public.notifications enable row level security;

drop policy if exists "Users can view own notifications" on public.notifications;
create policy "Users can view own notifications"
  on public.notifications
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can update own notification read status" on public.notifications;
create policy "Users can update own notification read status"
  on public.notifications
  for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

grant select, update on public.notifications to authenticated;

-- 8. Verified Customer Service Reviews
create table if not exists public.service_reviews (
  id uuid primary key default gen_random_uuid(),
  order_id text not null unique references public.payment_orders (order_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  service_id bigint references public.service_packages (id) on delete set null,
  customer_name text not null default '',
  rating integer not null check (rating between 1 and 5),
  comment text not null default '',
  admin_reply text not null default '',
  is_approved boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists service_reviews_approved_idx
  on public.service_reviews (is_approved, created_at desc);

drop trigger if exists service_reviews_touch_updated_at on public.service_reviews;
create trigger service_reviews_touch_updated_at
  before update on public.service_reviews
  for each row execute function private.touch_updated_at();

alter table public.service_reviews enable row level security;

drop policy if exists "Public can view approved reviews" on public.service_reviews;
create policy "Public can view approved reviews"
  on public.service_reviews
  for select
  to anon, authenticated
  using (is_approved = true or (select auth.uid()) = user_id);

grant select on public.service_reviews to anon, authenticated;

-- 9. Admin Activity Logs & Google Sheets Sync Logs (Backend service_role only)
create table if not exists public.admin_activity_logs (
  id uuid primary key default gen_random_uuid(),
  admin_user text not null,
  action text not null,
  entity_type text not null,
  entity_id text not null default '',
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_activity_logs_idx on public.admin_activity_logs (created_at desc);
alter table public.admin_activity_logs enable row level security;

create table if not exists public.google_sheets_sync_logs (
  id uuid primary key default gen_random_uuid(),
  order_id text not null,
  direction text not null check (direction in ('to_sheet', 'from_sheet')),
  status text not null check (status in ('success', 'failed')),
  error_message text not null default '',
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists google_sheets_sync_logs_order_idx
  on public.google_sheets_sync_logs (order_id, created_at desc);
alter table public.google_sheets_sync_logs enable row level security;

-- 10. Safe, idempotent backfill of existing payment_orders items into job_applications
do $$
declare
  ord record;
  it jsonb;
  mapped_status text;
  next_seq bigint;
  gen_app_code text;
  new_app_id uuid;
begin
  for ord in
    select po.*
    from public.payment_orders po
    where not exists (
      select 1 from public.job_applications ja where ja.order_id = po.order_id
    )
  loop
    mapped_status := case ord.work_status
      when 'Completed' then 'Completed'
      when 'In Progress' then 'Application Processing'
      when 'Processing' then 'Application Processing'
      when 'Rejected' then 'Rejected / Unable to Process'
      else 'Order Received'
    end;

    if jsonb_typeof(ord.items) = 'array' and jsonb_array_length(ord.items) > 0 then
      for it in select * from jsonb_array_elements(ord.items)
      loop
        next_seq := nextval('private.application_code_seq');
        gen_app_code := 'APP-' || extract(year from coalesce(ord.created_at, now()))::int || '-' || lpad(next_seq::text, 4, '0');

        insert into public.job_applications (
          app_code, order_id, user_id, client_code, circular_id,
          job_title, job_title_en, fee, status, customer_note, created_at
        ) values (
          gen_app_code,
          ord.order_id,
          ord.user_id,
          ord.client_code,
          case when (it->>'id') ~ '^\d+$' and exists (select 1 from public.job_circulars jc where jc.id = (it->>'id')::bigint)
            then (it->>'id')::bigint else null end,
          coalesce(nullif(it->>'title', ''), nullif(it->>'titleEn', ''), 'Job Application'),
          coalesce(nullif(it->>'titleEn', ''), nullif(it->>'title', ''), 'Job Application'),
          greatest(0, coalesce((it->>'fee')::int, 0)),
          mapped_status,
          coalesce(ord.admin_notes, ''),
          ord.created_at
        )
        returning id into new_app_id;

        insert into public.application_status_history (
          application_id, user_id, old_status, new_status, note, is_customer_visible, changed_by, created_at
        ) values (
          new_app_id,
          ord.user_id,
          '',
          mapped_status,
          'Order recorded in system.',
          true,
          'system',
          ord.created_at
        );
      end loop;
    end if;
  end loop;
end $$;
