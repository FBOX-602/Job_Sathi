-- Migration: Promo Codes & Payment Gateway Discounts
-- Target Project: educary-client-portal (swjlannnkyjmvwfzhmpp)
-- Non-destructive additive migration

create table if not exists public.promo_codes (
  id bigserial primary key,
  code text not null,
  description text not null default '',
  discount_type text not null default 'fixed' check (discount_type in ('fixed', 'percent')),
  discount_value integer not null check (discount_value > 0),
  max_discount integer check (max_discount is null or max_discount > 0),
  min_order_amount integer not null default 0 check (min_order_amount >= 0),
  usage_limit integer check (usage_limit is null or usage_limit > 0),
  used_count integer not null default 0 check (used_count >= 0),
  expires_at timestamptz,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_promo_codes_upper_code
  on public.promo_codes (upper(trim(code)));

create index if not exists idx_promo_codes_active
  on public.promo_codes (is_active, expires_at);

alter table public.promo_codes enable row level security;

drop trigger if exists promo_codes_touch_updated_at on public.promo_codes;
create trigger promo_codes_touch_updated_at
  before update on public.promo_codes
  for each row execute function private.touch_updated_at();

-- Extend payment_orders to persist original subtotal, discount, and applied promo code
alter table public.payment_orders
  add column if not exists promo_code text not null default '',
  add column if not exists original_amount integer not null default 0,
  add column if not exists discount_amount integer not null default 0;
