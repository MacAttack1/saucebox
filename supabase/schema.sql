-- =====================================================================
-- Saucebox database (Supabase / Postgres)
-- Paste into Supabase → SQL Editor → Run. Safe to run again after updates.
--
-- What it sets up
--   profiles        one row per account (name, plan)
--   families        a family group with an invite code
--   family_members  who is in which family (one family per account)
--   recipes         every recipe; owner-only edits, family can read shared ones
--   user_data       each account's grocery list, meal plan and settings
-- Row Level Security is ON for every table: the app's public (anon) key can
-- only ever read/write what the signed-in user is allowed to.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- tables ----------
create table if not exists public.profiles (
  id                 uuid primary key references auth.users(id) on delete cascade,
  display_name       text not null default '' check (char_length(display_name) <= 60),
  plan               text not null default 'free' check (plan in ('free', 'plus')),
  plan_expires_at    timestamptz,
  plan_source        text check (plan_source in ('app_store', 'play_store', 'stripe', 'manual')),
  stripe_customer_id text unique,
  created_at         timestamptz not null default now()
);

create table if not exists public.families (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 60),
  invite_code text not null unique check (invite_code ~ '^[A-Z0-9]{6}$'),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now()
);

create table if not exists public.family_members (
  family_id uuid not null references public.families(id) on delete cascade,
  user_id   uuid not null references auth.users(id) on delete cascade,
  role      text not null default 'member' check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (family_id, user_id)
);
create unique index if not exists family_members_one_family_per_user on public.family_members (user_id);

create table if not exists public.recipes (
  id         text primary key check (id ~ '^[A-Za-z0-9_-]{6,64}$'),
  owner_id   uuid not null default auth.uid() references auth.users(id) on delete cascade,
  family_id  uuid references public.families(id) on delete set null,
  data       jsonb not null check (jsonb_typeof(data) = 'object' and pg_column_size(data) < 400000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists recipes_owner_idx  on public.recipes (owner_id);
create index if not exists recipes_family_idx on public.recipes (family_id) where family_id is not null;

create table if not exists public.user_data (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  grocery    jsonb not null default '[]'::jsonb check (pg_column_size(grocery) < 400000),
  plan       jsonb not null default '{}'::jsonb check (pg_column_size(plan) < 200000),
  settings   jsonb not null default '{}'::jsonb check (pg_column_size(settings) < 20000),
  updated_at timestamptz not null default now()
);

-- v1.5: pantry (what you already have at home)
alter table public.user_data add column if not exists pantry jsonb not null default '[]'::jsonb;
do $$ begin
  alter table public.user_data add constraint user_data_pantry_size check (pg_column_size(pantry) < 200000);
exception when duplicate_object then null; end $$;

-- v1.5: grocery store connections (Kroger). Tokens are only ever read by the server functions.
create table if not exists public.store_connections (
  user_id        uuid not null references auth.users(id) on delete cascade,
  provider       text not null check (provider in ('kroger')),
  access_token   text,
  refresh_token  text,
  expires_at     timestamptz,
  location_id    text,
  location_name  text,
  updated_at     timestamptz not null default now(),
  primary key (user_id, provider)
);
create table if not exists public.oauth_states (
  state      text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  provider   text not null,
  created_at timestamptz not null default now()
);

-- ---------- helpers ----------
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists recipes_touch on public.recipes;
create trigger recipes_touch before update on public.recipes
  for each row execute function public.touch_updated_at();
drop trigger if exists user_data_touch on public.user_data;
create trigger user_data_touch before update on public.user_data
  for each row execute function public.touch_updated_at();

-- SECURITY DEFINER so policies can check membership without recursive RLS
create or replace function public.is_family_member(fid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.family_members where family_id = fid and user_id = auth.uid());
$$;

create or replace function public.my_family_id() returns uuid
language sql stable security definer set search_path = public as $$
  select family_id from public.family_members where user_id = auth.uid() limit 1;
$$;

create or replace function public.has_plus(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select plan = 'plus' and (plan_expires_at is null or plan_expires_at > now())
                   from public.profiles where id = uid), false);
$$;

-- Family size: free families hold 2 people, Plus families 10 (owner's plan decides).
create or replace function public.family_limit(fid uuid) returns int
language sql stable security definer set search_path = public as $$
  select case when public.has_plus((select owner_id from public.families where id = fid)) then 10 else 2 end;
$$;

create or replace function public.new_invite_code() returns text
language plpgsql volatile set search_path = public as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O/1/I
  bytes bytea;
  code text;
begin
  loop
    bytes := gen_random_bytes(6);
    code := '';
    for i in 0..5 loop
      code := code || substr(alphabet, (get_byte(bytes, i) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.families where invite_code = code);
  end loop;
  return code;
end $$;

-- New account → profile row (name comes from the sign-up form)
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'name'), ''), split_part(coalesce(new.email, ''), '@', 1)), 60))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- row level security ----------
alter table public.profiles       enable row level security;
alter table public.families       enable row level security;
alter table public.family_members enable row level security;
alter table public.recipes        enable row level security;
alter table public.user_data      enable row level security;

drop policy if exists "profiles: read self and family" on public.profiles;
create policy "profiles: read self and family" on public.profiles for select to authenticated
  using (id = auth.uid() or exists (
    select 1 from public.family_members m where m.user_id = profiles.id and m.family_id = public.my_family_id()));
drop policy if exists "profiles: update own" on public.profiles;
create policy "profiles: update own" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
-- users may change their name only; plan fields are written by the billing webhooks (service role)
revoke insert, update, delete on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;

drop policy if exists "families: members read" on public.families;
create policy "families: members read" on public.families for select to authenticated
  using (public.is_family_member(id));
revoke insert, update, delete on public.families from anon, authenticated;
grant select on public.families to authenticated;

drop policy if exists "family_members: members read" on public.family_members;
create policy "family_members: members read" on public.family_members for select to authenticated
  using (public.is_family_member(family_id));
revoke insert, update, delete on public.family_members from anon, authenticated;
grant select on public.family_members to authenticated;

drop policy if exists "recipes: read own and family" on public.recipes;
create policy "recipes: read own and family" on public.recipes for select to authenticated
  using (owner_id = auth.uid() or (family_id is not null and public.is_family_member(family_id)));
drop policy if exists "recipes: insert own" on public.recipes;
create policy "recipes: insert own" on public.recipes for insert to authenticated
  with check (owner_id = auth.uid() and (family_id is null or public.is_family_member(family_id)));
drop policy if exists "recipes: update own" on public.recipes;
create policy "recipes: update own" on public.recipes for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid() and (family_id is null or public.is_family_member(family_id)));
drop policy if exists "recipes: delete own" on public.recipes;
create policy "recipes: delete own" on public.recipes for delete to authenticated
  using (owner_id = auth.uid());
revoke all on public.recipes from anon;
grant select, insert, update, delete on public.recipes to authenticated;

drop policy if exists "user_data: own" on public.user_data;
create policy "user_data: own" on public.user_data for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.user_data from anon;
grant select, insert, update, delete on public.user_data to authenticated;

-- store tokens: no access at all for app users (server functions use the service role)
alter table public.store_connections enable row level security;
alter table public.oauth_states      enable row level security;
revoke all on public.store_connections from anon, authenticated;
revoke all on public.oauth_states      from anon, authenticated;

-- ---------- app functions (called with supabase rpc) ----------
create or replace function public.ensure_profile() returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  insert into public.profiles (id, display_name)
  select u.id, left(coalesce(nullif(trim(u.raw_user_meta_data ->> 'name'), ''), split_part(coalesce(u.email, ''), '@', 1)), 60)
  from auth.users u where u.id = uid
  on conflict (id) do nothing;
end $$;

-- Everything the Family screen needs in one call
create or replace function public.get_family() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare uid uuid := auth.uid(); fid uuid;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  select family_id into fid from public.family_members where user_id = uid;
  if fid is null then return null; end if;
  return jsonb_build_object(
    'id', f.id, 'name', f.name, 'invite_code', f.invite_code, 'owner_id', f.owner_id,
    'limit', public.family_limit(f.id),
    'members', (select coalesce(jsonb_agg(jsonb_build_object(
                    'user_id', m.user_id, 'role', m.role, 'joined_at', m.joined_at,
                    'name', coalesce(nullif(p.display_name, ''), 'Family member')) order by m.joined_at), '[]'::jsonb)
                from public.family_members m left join public.profiles p on p.id = m.user_id
                where m.family_id = f.id))
  from public.families f where f.id = fid;
end $$;

create or replace function public.create_family(p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); fid uuid; nm text := left(trim(coalesce(p_name, '')), 60);
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if nm = '' then raise exception 'name_required'; end if;
  if exists (select 1 from public.family_members where user_id = uid) then raise exception 'already_in_family'; end if;
  insert into public.families (name, invite_code, owner_id) values (nm, public.new_invite_code(), uid) returning id into fid;
  insert into public.family_members (family_id, user_id, role) values (fid, uid, 'owner');
  return public.get_family();
end $$;

create or replace function public.join_family(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); fid uuid; code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if exists (select 1 from public.family_members where user_id = uid) then raise exception 'already_in_family'; end if;
  select id into fid from public.families where invite_code = code for update;
  if fid is null then raise exception 'invalid_code'; end if;
  if (select count(*) from public.family_members where family_id = fid) >= public.family_limit(fid) then
    raise exception 'family_full';
  end if;
  insert into public.family_members (family_id, user_id, role) values (fid, uid, 'member');
  return public.get_family();
end $$;

create or replace function public.leave_family() returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); fid uuid; was_owner boolean; next_owner uuid;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  select family_id, role = 'owner' into fid, was_owner from public.family_members where user_id = uid;
  if fid is null then return; end if;
  perform 1 from public.families where id = fid for update;
  update public.recipes set family_id = null where owner_id = uid and family_id = fid;  -- take my recipes with me
  delete from public.family_members where family_id = fid and user_id = uid;
  if was_owner then
    select user_id into next_owner from public.family_members where family_id = fid order by joined_at, user_id limit 1;
    if next_owner is null then
      delete from public.families where id = fid;
    else
      update public.families set owner_id = next_owner where id = fid;
      update public.family_members set role = 'owner' where family_id = fid and user_id = next_owner;
    end if;
  end if;
end $$;

create or replace function public.remove_family_member(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); fid uuid;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  select id into fid from public.families where owner_id = uid;
  if fid is null then raise exception 'not_owner'; end if;
  if p_user = uid then raise exception 'cannot_remove_self'; end if;
  if not exists (select 1 from public.family_members where family_id = fid and user_id = p_user) then raise exception 'not_a_member'; end if;
  update public.recipes set family_id = null where owner_id = p_user and family_id = fid;
  delete from public.family_members where family_id = fid and user_id = p_user;
  return public.get_family();
end $$;

create or replace function public.new_family_invite_code() returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  update public.families set invite_code = public.new_invite_code() where owner_id = uid;
  if not found then raise exception 'not_owner'; end if;
  return public.get_family();
end $$;

create or replace function public.rename_family(p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); nm text := left(trim(coalesce(p_name, '')), 60);
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if nm = '' then raise exception 'name_required'; end if;
  update public.families set name = nm where owner_id = uid;
  if not found then raise exception 'not_owner'; end if;
  return public.get_family();
end $$;

-- In-app account deletion (required by the App Store and Google Play)
create or replace function public.delete_account() returns void
language plpgsql security definer set search_path = public, auth as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  perform public.leave_family();      -- hands the family to someone else first
  delete from auth.users where id = uid;  -- cascades to profiles, recipes, user_data
end $$;

-- Only signed-in users may call the app functions; internal helpers stay private
revoke execute on function public.ensure_profile(), public.get_family(), public.create_family(text),
  public.join_family(text), public.leave_family(), public.remove_family_member(uuid),
  public.new_family_invite_code(), public.rename_family(text), public.delete_account()
  from public, anon;
grant execute on function public.ensure_profile(), public.get_family(), public.create_family(text),
  public.join_family(text), public.leave_family(), public.remove_family_member(uuid),
  public.new_family_invite_code(), public.rename_family(text), public.delete_account()
  to authenticated;
revoke execute on function public.new_invite_code(), public.handle_new_user(), public.has_plus(uuid),
  public.family_limit(uuid) from public, anon, authenticated;
grant execute on function public.is_family_member(uuid), public.my_family_id() to authenticated;
revoke execute on function public.is_family_member(uuid), public.my_family_id() from public, anon;
