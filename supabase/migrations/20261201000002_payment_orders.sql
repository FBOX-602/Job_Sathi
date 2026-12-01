-- Migration: Payment Orders table with Payment Status + Work Status + Strict RLS
-- Target Project: educary-client-portal (swjlannnkyjmvwfzhmpp)

create table if not exists public.payment_orders (
  id uuid primary key default gen_random_uuid(),
  order_id text unique not null,
  user_id uuid references auth.users (id) on delete set null,
  client_code text not null default '',
  customer_name text not null,
  phone_number text not null,
  email text not null,
  payment_method text not null check (payment_method in ('bKash', 'Nagad', 'Rocket')),
  trx_id text not null,
  amount integer not null check (amount > 0),
  items jsonb not null default '[]'::jsonb,
  payment_status text not null default 'Pending' check (payment_status in ('Pending', 'Verified', 'Rejected')),
  work_status text not null default 'Pending' check (work_status in ('Pending', 'In Progress', 'Completed', 'Rejected')),
  admin_notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payment_orders_user_id_created_at_idx
  on public.payment_orders (user_id, created_at desc);

drop trigger if exists payment_orders_touch_updated_at on public.payment_orders;
create trigger payment_orders_touch_updated_at
  before update on public.payment_orders
  for each row execute function private.touch_updated_at();

alter table public.payment_orders enable row level security;

drop policy if exists "Users can view own payment orders" on public.payment_orders;
create policy "Users can view own payment orders"
  on public.payment_orders
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.payment_orders to authenticated;
