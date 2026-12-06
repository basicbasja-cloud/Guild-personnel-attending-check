begin;

create schema if not exists league_internal;
revoke all on schema league_internal from public, anon, authenticated;

-- Serialize deletes and plan moves across both tables. Updating the same row
-- also prevents two repeatable-read transactions from both removing a last item.
create table if not exists league_internal.structure_lock (
  singleton boolean primary key check (singleton),
  revision bigint not null default 0
);
insert into league_internal.structure_lock (singleton) values (true)
on conflict do nothing;

create or replace function league_internal.lock_structure()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update league_internal.structure_lock
  set revision = revision + 1
  where singleton;
  return null;
end;
$$;

create or replace function league_internal.keep_season()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.league_seasons where id <> old.id) then
    raise exception 'Keep at least one season.';
  end if;
  -- Older seasons can be empty. In that case keep the last board-wide plan too.
  if exists (select 1 from public.league_plans where season_id = old.id)
     and not exists (select 1 from public.league_plans where season_id <> old.id) then
    raise exception 'Create a plan in another season before deleting this season.';
  end if;
  return old;
end;
$$;

create or replace function league_internal.keep_season_plan()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.season_id = old.season_id then
    return new;
  end if;
  -- Cascading plan deletes follow their parent season removal. The season
  -- trigger has already checked both board-wide minimums in that transaction.
  if exists (select 1 from public.league_seasons where id = old.season_id)
     and not exists (
       select 1 from public.league_plans where season_id = old.season_id and id <> old.id
     ) then
    raise exception 'Keep at least one plan in this season.';
  end if;
  if tg_op = 'UPDATE' then return new; end if;
  -- Some existing projects use a non-cascading foreign key for drawings.
  if to_regclass('public.league_drawings') is not null then
    execute 'delete from public.league_drawings where plan_id = $1' using old.id;
  end if;
  return old;
end;
$$;

revoke execute on function league_internal.lock_structure() from public, anon, authenticated;
revoke execute on function league_internal.keep_season() from public, anon, authenticated;
revoke execute on function league_internal.keep_season_plan() from public, anon, authenticated;

drop trigger if exists league_seasons_lock_structure on public.league_seasons;
create trigger league_seasons_lock_structure before delete on public.league_seasons
for each statement execute function league_internal.lock_structure();

drop trigger if exists league_plans_lock_structure on public.league_plans;
create trigger league_plans_lock_structure before delete or update of season_id on public.league_plans
for each statement execute function league_internal.lock_structure();

drop trigger if exists league_seasons_keep_one on public.league_seasons;
create trigger league_seasons_keep_one before delete on public.league_seasons
for each row execute function league_internal.keep_season();

drop trigger if exists league_plans_keep_one on public.league_plans;
create trigger league_plans_keep_one before delete or update of season_id on public.league_plans
for each row execute function league_internal.keep_season_plan();

create or replace function public.create_league_season_with_plan(season_name text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  next_season public.league_seasons;
  first_plan public.league_plans;
begin
  if season_name is null or char_length(btrim(season_name)) not between 1 and 80 then
    raise exception 'Enter a season name of 1 to 80 characters.';
  end if;
  insert into public.league_seasons (name) values (btrim(season_name)) returning * into next_season;
  insert into public.league_plans (season_id, name, sort_order)
  values (next_season.id, 'Plan 1', 0) returning * into first_plan;
  return jsonb_build_object('season', to_jsonb(next_season), 'plan', to_jsonb(first_plan));
end;
$$;

create or replace function public.delete_league_item(item_kind text, item_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if item_kind = 'season' then
    delete from public.league_seasons where id = item_id;
  elsif item_kind = 'plan' then
    delete from public.league_plans where id = item_id;
  else
    raise exception 'Unknown league item.';
  end if;
  if not found then
    raise exception 'This item is no longer available to delete.';
  end if;
end;
$$;

-- Inserts stay under the table RLS policies. The trigger serializes plan
-- creation with deletes and assigns the next order within the same write.
create or replace function league_internal.next_plan_order()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.sort_order is null then
    select coalesce(max(sort_order), -1) + 1 into new.sort_order
    from public.league_plans where season_id = new.season_id;
  end if;
  return new;
end;
$$;

revoke execute on function league_internal.next_plan_order() from public, anon, authenticated;
drop trigger if exists league_plans_lock_insert on public.league_plans;
create trigger league_plans_lock_insert before insert on public.league_plans
for each statement execute function league_internal.lock_structure();
drop trigger if exists league_plans_next_order on public.league_plans;
create trigger league_plans_next_order before insert on public.league_plans
for each row execute function league_internal.next_plan_order();

revoke execute on function public.create_league_season_with_plan(text) from public, anon;
revoke execute on function public.delete_league_item(text, uuid) from public, anon;
grant execute on function public.create_league_season_with_plan(text) to authenticated;
grant execute on function public.delete_league_item(text, uuid) to authenticated;

commit;
