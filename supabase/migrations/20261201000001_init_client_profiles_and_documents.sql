-- Migration: Client Profiles + Document Metadata + Auto-Provisioning + Strict RLS
-- Target Project: educary-client-portal (swjlannnkyjmvwfzhmpp)

create schema if not exists private;

create sequence if not exists private.client_code_seq start with 1 increment by 1;

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  client_code text unique not null,
  full_name text not null default '',
  mobile_number text not null default '',
  email text not null default '',
  date_of_birth date,
  nid_number text not null default '',
  gender text not null default '',
  highest_education text not null default '',
  district text not null default '',
  ssc_result_board text not null default '',
  hsc_result_board text not null default '',
  graduation_details text not null default '',
  full_address text not null default '',
  drive_root_folder_id text,
  drive_photo_folder_id text,
  drive_docs_folder_id text,
  profile_photo_file_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.client_documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  client_code text not null,
  doc_type text not null check (doc_type in (
    'profile_photo',
    'educational_certificate',
    'nid_birth_certificate',
    'other_document'
  )),
  file_name text not null,
  mime_type text not null,
  file_size bigint not null check (file_size > 0),
  drive_file_id text not null unique,
  drive_folder_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists client_documents_user_id_created_at_idx
  on public.client_documents (user_id, created_at desc);

create or replace function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Prevent authenticated browser clients from modifying system-managed Drive IDs, client_code, or email
create or replace function private.protect_profile_system_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    new.client_code := old.client_code;
    new.email := old.email;
    new.drive_root_folder_id := old.drive_root_folder_id;
    new.drive_photo_folder_id := old.drive_photo_folder_id;
    new.drive_docs_folder_id := old.drive_docs_folder_id;
    new.profile_photo_file_id := old.profile_photo_file_id;
  end if;
  return new;
end;
$$;

-- Automatically create a profile with sequential CLIENT-XXXX code on first Google Sign-In
create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_num bigint;
  generated_code text;
begin
  next_num := nextval('private.client_code_seq');
  generated_code := 'CLIENT-' || lpad(next_num::text, 4, '0');

  insert into public.profiles (id, client_code, full_name, email)
  values (
    new.id,
    generated_code,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', ''),
    coalesce(new.email, '')
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

revoke execute on function private.handle_new_user() from public, anon, authenticated;
revoke execute on function private.touch_updated_at() from public, anon, authenticated;
revoke execute on function private.protect_profile_system_columns() from public, anon, authenticated;

drop trigger if exists profiles_touch_updated_at on public.profiles;
create trigger profiles_touch_updated_at
  before update on public.profiles
  for each row execute function private.touch_updated_at();

drop trigger if exists profiles_protect_system_columns on public.profiles;
create trigger profiles_protect_system_columns
  before update on public.profiles
  for each row execute function private.protect_profile_system_columns();

drop trigger if exists client_documents_touch_updated_at on public.client_documents;
create trigger client_documents_touch_updated_at
  before update on public.client_documents
  for each row execute function private.touch_updated_at();

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

alter table public.profiles enable row level security;
alter table public.client_documents enable row level security;

drop policy if exists "Users can view own profile" on public.profiles;
create policy "Users can view own profile"
  on public.profiles
  for select
  to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles
  for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

drop policy if exists "Users can view own documents" on public.client_documents;
create policy "Users can view own documents"
  on public.client_documents
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

grant usage on schema public to authenticated;
grant select, update on public.profiles to authenticated;
grant select on public.client_documents to authenticated;
