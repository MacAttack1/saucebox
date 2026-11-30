-- Saucebox schema tests. Run against a fresh database with shim.sql + schema.sql loaded.
\set ON_ERROR_STOP 1
\set QUIET 1

-- users
insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-00000000000a', 'alice@x.com', '{"name":"Alice"}'),
  ('00000000-0000-0000-0000-00000000000b', 'bob@x.com',   '{"name":"Bob"}'),
  ('00000000-0000-0000-0000-00000000000c', 'carol@x.com', '{}'),
  ('00000000-0000-0000-0000-00000000000d', 'dave@x.com',  '{"name":"Dave"}');

-- test helpers (run as postgres)
create or replace function pg_temp.assert(cond boolean, msg text) returns void language plpgsql as $$
begin if cond is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok - %', msg; end $$;

select pg_temp.assert((select display_name from profiles where id = '00000000-0000-0000-0000-00000000000a') = 'Alice', 'signup trigger creates profile with name');
select pg_temp.assert((select display_name from profiles where id = '00000000-0000-0000-0000-00000000000c') = 'carol', 'profile falls back to email name');

-- act as a user: role + JWT subject, exactly like PostgREST does
create or replace function pg_temp.as_user(u text) returns void language plpgsql as $$
begin perform set_config('request.jwt.claim.sub', u, false); end $$;

-- ===== Alice creates a family =====
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
select (public.create_family('The Smiths') ->> 'invite_code') as code \gset
reset role;
select pg_temp.assert(:'code' ~ '^[A-Z2-9]{6}$', 'invite code is 6 readable characters');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
do $$ begin perform public.create_family('Second'); raise exception 'FAIL: second family allowed';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; raise notice 'ok - one family per person (%)', sqlerrm; end $$;
do $$ begin perform public.create_family('   '); raise exception 'FAIL: blank name allowed';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; raise notice 'ok - family name required'; end $$;

-- ===== Bob joins with a messy code =====
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select lower(substr(:'code', 1, 3)) || '-' || lower(substr(:'code', 4)) as messy \gset
select pg_temp.assert(jsonb_array_length(public.join_family(:'messy') -> 'members') = 2, 'join with lowercase/dashed code works');
do $$ begin perform public.join_family('ZZZZZZ'); raise exception 'FAIL';
exception when others then if sqlerrm = 'FAIL' then raise exception 'FAIL: bad code accepted'; end if; raise notice 'ok - already-in-family or bad code rejected (%)', sqlerrm; end $$;

-- ===== Carol can't join: free family holds 2 =====
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000c'); set role authenticated;
do $$ begin perform public.join_family('ZZZZZZ'); raise exception 'FAIL: invalid code accepted';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; perform pg_temp.assert(sqlerrm = 'invalid_code', 'invalid code rejected'); end $$;
select :'code' as c \gset
do $$ declare c text := current_setting('my.code', true); begin end $$;
reset role; select set_config('my.code', :'code', false); select pg_temp.as_user('00000000-0000-0000-0000-00000000000c'); set role authenticated;
do $$ begin perform public.join_family(current_setting('my.code')); raise exception 'FAIL: 3rd member joined a free family';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; perform pg_temp.assert(sqlerrm = 'family_full', 'free family is capped at 2'); end $$;

-- ===== Users can't give themselves Plus =====
do $$ begin update public.profiles set plan = 'plus' where id = auth.uid(); raise exception 'FAIL: user changed own plan';
exception when insufficient_privilege then raise notice 'ok - users cannot change their plan'; end $$;
update public.profiles set display_name = 'Caz' where id = auth.uid();
reset role;
select pg_temp.assert((select display_name from profiles where id = '00000000-0000-0000-0000-00000000000c') = 'Caz', 'users can rename themselves');

-- ===== Alice gets Plus (as the billing webhook would) → Carol can join =====
set role service_role;
update public.profiles set plan = 'plus', plan_source = 'stripe', plan_expires_at = now() + interval '30 days' where id = '00000000-0000-0000-0000-00000000000a';
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000c'); set role authenticated;
select pg_temp.assert((public.join_family(current_setting('my.code')) ->> 'limit')::int = 10, 'Plus owner raises family limit to 10');
reset role;
-- expired Plus counts as free
update profiles set plan_expires_at = now() - interval '1 day' where id = '00000000-0000-0000-0000-00000000000a';
select pg_temp.assert(not has_plus('00000000-0000-0000-0000-00000000000a'), 'expired Plus is not Plus');
update profiles set plan_expires_at = now() + interval '30 days' where id = '00000000-0000-0000-0000-00000000000a';

-- ===== Recipes =====
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
insert into recipes (id, data) values ('alice_private1', '{"title":"Secret sauce"}');
insert into recipes (id, family_id, data) values ('alice_shared1', public.my_family_id(), '{"title":"Grandma lasagna"}');
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select pg_temp.assert((select count(*) from recipes) = 1 and (select data->>'title' from recipes) = 'Grandma lasagna', 'family sees shared recipe only');
update recipes set data = '{"title":"hacked"}' where id = 'alice_shared1';
delete from recipes where id = 'alice_shared1';
reset role;
select pg_temp.assert((select data->>'title' from recipes where id = 'alice_shared1') = 'Grandma lasagna', 'family cannot edit or delete someone else''s recipe');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
do $$ begin insert into recipes (id, owner_id, data) values ('bob_fake01', '00000000-0000-0000-0000-00000000000a', '{}'); raise exception 'FAIL: inserted as someone else';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; raise notice 'ok - cannot create recipes as another user'; end $$;
do $$ begin insert into recipes (id, data) values ('alice_shared1', '{"title":"x"}') on conflict (id) do update set data = excluded.data; raise exception 'FAIL: upsert overwrote another user''s recipe';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; raise notice 'ok - upsert cannot take over another user''s recipe (%)', sqlerrm; end $$;
do $$ begin insert into recipes (id, data) values ('bad id!', '{}'); raise exception 'FAIL: bad id';
exception when check_violation then raise notice 'ok - recipe ids are validated'; end $$;
insert into recipes (id, family_id, data) values ('bob_shared01', public.my_family_id(), '{"title":"Bob chili"}');
insert into user_data (grocery) values ('[{"name":"milk"}]');
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000d'); set role authenticated;
select pg_temp.assert((select count(*) from recipes) = 0, 'outsider sees no recipes');
select pg_temp.assert((select count(*) from families) = 0 and (select count(*) from family_members) = 0, 'outsider sees no families');
select pg_temp.assert((select count(*) from profiles) = 1, 'outsider sees only own profile');
select pg_temp.assert((select count(*) from user_data) = 0, 'outsider cannot read others'' grocery lists');
select pg_temp.assert(public.get_family() is null, 'get_family is null when not in a family');
do $$ begin insert into recipes (id, family_id, data) values ('dave_sneak1', (select id from families limit 1), '{}');
  insert into recipes (id, family_id, data) select 'dave_sneak2', family_id, '{}' from (select '00000000-0000-0000-0000-000000000000'::uuid as family_id) x;
  raise exception 'FAIL: shared into a family he is not in';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; raise notice 'ok - cannot share into a family you are not in'; end $$;
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select pg_temp.assert((select count(*) from profiles) = 3, 'members can see family members'' names');
do $$ begin perform public.remove_family_member('00000000-0000-0000-0000-00000000000c'); raise exception 'FAIL: non-owner removed someone';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; perform pg_temp.assert(sqlerrm = 'not_owner', 'only the owner can remove members'); end $$;

-- ===== anon (not signed in) gets nothing =====
reset role; select pg_temp.as_user(''); set role anon;
do $$ begin perform count(*) from public.recipes; raise exception 'FAIL: anon read recipes';
exception when insufficient_privilege then raise notice 'ok - anon cannot read recipes'; end $$;
do $$ begin perform public.join_family('ABCDEF'); raise exception 'FAIL: anon called rpc';
exception when insufficient_privilege then raise notice 'ok - anon cannot call app functions'; end $$;

-- ===== Bob leaves: his shared recipe goes private =====
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select public.leave_family();
select pg_temp.assert((select family_id from recipes where id = 'bob_shared01') is null, 'leaving unshares your recipes');
select pg_temp.assert((select count(*) from recipes) = 1, 'after leaving you only see your own recipes');
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
select pg_temp.assert(not exists (select 1 from recipes where id = 'bob_shared01'), 'family no longer sees recipes of someone who left');

-- ===== owner tools =====
select (public.new_family_invite_code() ->> 'invite_code') as code2 \gset
select pg_temp.assert(:'code2' <> :'code', 'owner can make a new invite code');
select pg_temp.assert((public.rename_family('Smith Kitchen') ->> 'name') = 'Smith Kitchen', 'owner can rename family');
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
do $$ begin perform public.join_family(current_setting('my.code')); raise exception 'FAIL: old code still works';
exception when others then if sqlerrm like 'FAIL%' then raise; end if; perform pg_temp.assert(sqlerrm = 'invalid_code', 'old invite code stops working'); end $$;
reset role; select set_config('my.code2', :'code2', false); select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select public.join_family(current_setting('my.code2'));
reset role; select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
select pg_temp.assert(jsonb_array_length(public.remove_family_member('00000000-0000-0000-0000-00000000000b') -> 'members') = 2, 'owner can remove a member');

-- ===== owner leaves: ownership moves to the next member =====
select public.leave_family();
reset role;
select pg_temp.assert((select owner_id from families) = '00000000-0000-0000-0000-00000000000c', 'family passes to next member when owner leaves');
select pg_temp.assert((select role from family_members where user_id = '00000000-0000-0000-0000-00000000000c') = 'owner', 'new owner has owner role');
select pg_temp.assert((select family_id from recipes where id = 'alice_shared1') is null, 'departing owner''s recipes are unshared');

-- ===== account deletion =====
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c'); set role authenticated;
insert into recipes (id, family_id, data) values ('carol_r0001', public.my_family_id(), '{"title":"c"}');
select public.delete_account();
reset role;
select pg_temp.assert(not exists (select 1 from auth.users where id = '00000000-0000-0000-0000-00000000000c'), 'delete_account removes the login');
select pg_temp.assert(not exists (select 1 from recipes where owner_id = '00000000-0000-0000-0000-00000000000c'), 'delete_account removes their recipes');
select pg_temp.assert(not exists (select 1 from profiles where id = '00000000-0000-0000-0000-00000000000c'), 'delete_account removes their profile');
select pg_temp.assert((select count(*) from families) = 0, 'empty family is deleted with its last member');
select pg_temp.assert(exists (select 1 from recipes where id = 'alice_private1'), 'other users'' recipes are untouched');

-- ===== pantry + store connections =====
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000e1', 'erin@x.com');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1'); set role authenticated;
insert into user_data (pantry) values ('[{"name":"olive oil"}]');
select pg_temp.assert((select pantry->0->>'name' from user_data) = 'olive oil', 'pantry saves with your account');
do $$ begin perform count(*) from public.store_connections; raise exception 'FAIL: app users can read store tokens';
exception when insufficient_privilege then raise notice 'ok - store tokens are hidden from app users'; end $$;
do $$ begin insert into public.oauth_states (state, user_id, provider) values ('x', auth.uid(), 'kroger'); raise exception 'FAIL: app users can write oauth states';
exception when insufficient_privilege then raise notice 'ok - oauth states are server-only'; end $$;
reset role;
set role service_role;
insert into public.store_connections (user_id, provider, refresh_token) values ('00000000-0000-0000-0000-0000000000e1', 'kroger', 'rt');
reset role;
select pg_temp.assert((select count(*) from store_connections) = 1, 'server functions can store Kroger tokens');
delete from auth.users where id = '00000000-0000-0000-0000-0000000000e1';
select pg_temp.assert((select count(*) from store_connections) = 0, 'deleting an account deletes its store tokens');

\echo ALL TESTS PASSED
