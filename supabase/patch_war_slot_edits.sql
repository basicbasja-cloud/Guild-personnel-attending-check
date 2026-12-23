begin;

-- Coordinate old clients' direct writes with the compare-and-set RPC during rollout.
create or replace function public.lock_war_membership_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  setup_id uuid;
begin
  if tg_op = 'DELETE' then setup_id := old.war_setup_id;
  else setup_id := new.war_setup_id;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(setup_id::text, 41027));
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists war_membership_write_lock on public.war_party_members;
create trigger war_membership_write_lock
before insert or update or delete on public.war_party_members
for each row execute function public.lock_war_membership_write();

create or replace function public.edit_war_slots(board_id uuid, changes jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  slot record;
  occupants uuid[];
begin
  if not exists (
    select 1 from public.profiles where id = (select auth.uid())
      and is_management and access_granted and not is_disabled
  ) then
    raise exception 'Your account cannot edit War Setup.' using errcode = '42501';
  end if;
  if jsonb_typeof(changes) is distinct from 'array' then
    raise exception 'Invalid slot changes.';
  end if;
  if jsonb_array_length(changes) not between 1 and 12 then
    raise exception 'Invalid number of slots.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(board_id::text, 41027));
  if not exists (select 1 from public.war_setups where id = board_id and type = 'war') then
    raise exception 'This war board no longer exists.';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(changes) as c(party_id uuid, position integer)
    group by c.party_id, c.position having count(*) > 1
  ) then
    raise exception 'Each slot can only be edited once.';
  end if;

  for slot in select * from jsonb_to_recordset(changes)
    as c(party_id uuid, position integer, expected_user_ids uuid[], next_user_id uuid)
  loop
    if slot.position is null or slot.expected_user_ids is null
      or (slot.party_id is null and slot.position not between 1 and 20)
      or (slot.party_id is not null and (
        slot.position not between 1 and 6 or not exists (
          select 1 from public.war_parties p join public.war_groups g on g.id = p.group_id
          where p.id = slot.party_id and g.war_setup_id = board_id
        )
      )) then
      raise exception 'This slot is unavailable.';
    end if;

    select array(select m.user_id from public.war_party_members m
      where m.war_setup_id = board_id and m.party_id is not distinct from slot.party_id
        and m.position = slot.position and m.is_substitute = (slot.party_id is null)
      order by m.user_id) into occupants;

    if occupants is distinct from array(select unnest(slot.expected_user_ids) order by 1) then
      return jsonb_build_object('status', 'conflict', 'party_id', slot.party_id,
        'position', slot.position, 'user_ids', to_jsonb(occupants));
    end if;

    if slot.next_user_id is not null and not exists (
      select 1 from public.profiles where id = slot.next_user_id and not is_disabled
    ) then
      raise exception 'An inactive member cannot be assigned.';
    end if;
  end loop;

  -- A player cannot occupy two requested slots. Reject before any writes.
  if exists (
    select 1 from jsonb_to_recordset(changes) as c(next_user_id uuid)
    where c.next_user_id is not null
    group by c.next_user_id having count(*) > 1
  ) then
    raise exception 'A player cannot occupy multiple slots.' using errcode = '23505';
  end if;

  -- Only delete players actually removed from the edited slots. Moving or
  -- swapping an assigned player preserves their row and emits one UPDATE.
  delete from public.war_party_members m
  using jsonb_to_recordset(changes) as c(party_id uuid, position integer)
  where m.war_setup_id = board_id and m.party_id is not distinct from c.party_id
    and m.position = c.position and m.is_substitute = (c.party_id is null)
    and not exists (
      select 1 from jsonb_to_recordset(changes) as desired(next_user_id uuid)
      where desired.next_user_id = m.user_id
    );

  update public.war_party_members m
  set party_id = desired.party_id,
      position = desired.position,
      is_substitute = desired.party_id is null
  from jsonb_to_recordset(changes) as desired(party_id uuid, position integer, next_user_id uuid)
  where m.war_setup_id = board_id and m.user_id = desired.next_user_id
    and exists (
      select 1 from jsonb_to_recordset(changes) as original(expected_user_ids uuid[])
      where m.user_id = any(original.expected_user_ids)
    )
    and (m.party_id, m.position, m.is_substitute) is distinct from
        (desired.party_id, desired.position, desired.party_id is null);

  -- Insert only newly assigned players. Existing players outside the edited
  -- slots still hit the unique constraint, preserving conflict protection.
  insert into public.war_party_members (war_setup_id, party_id, position, user_id, is_substitute)
  select board_id, c.party_id, c.position, c.next_user_id, c.party_id is null
  from jsonb_to_recordset(changes) as c(party_id uuid, position integer, next_user_id uuid)
  where c.next_user_id is not null
    and not exists (
      select 1 from jsonb_to_recordset(changes) as original(expected_user_ids uuid[])
      where c.next_user_id = any(original.expected_user_ids)
    );

  -- UPDATE events can be scoped to a board. Realtime cannot filter DELETE
  -- events by a non-key column, so a removal also publishes this change.
  update public.war_setups set updated_at = clock_timestamp() where id = board_id;

  return jsonb_build_object('status', 'saved');
end;
$$;

revoke execute on function public.edit_war_slots(uuid, jsonb) from public, anon;
grant execute on function public.edit_war_slots(uuid, jsonb) to authenticated;

commit;
