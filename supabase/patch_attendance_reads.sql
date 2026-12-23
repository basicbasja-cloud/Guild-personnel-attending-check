-- Attendance read RPCs preserve the existing JSON shape and RLS checks.
-- Weekly board: use regular joins instead of per-row lateral selects.
-- Response log: reuse profile JSON when a member appears in multiple weeks.

begin;

create or replace function public.get_attendance_week(target_week_start date)
returns table(id uuid, user_id uuid, week_start date, status text, created_at timestamptz, updated_at timestamptz, set_by uuid, profile jsonb, set_by_profile jsonb)
language sql stable security invoker set search_path = ''
as $function$
  select a.id, a.user_id, a.week_start, a.status, a.created_at, a.updated_at, a.set_by,
    case when p.id is not null then row_to_json(p)::jsonb end,
    case when editor.id is not null then row_to_json(editor)::jsonb end
  from public.attendance a
  left join (select p.id, p.username, p.avatar_url, p.character_name, p.character_class, p.main_skill_name, p.main_skill_level, p.sub_skill_name, p.sub_skill_level, p.is_disabled from public.profiles p) p on p.id = a.user_id
  left join (select p.id, p.username from public.profiles p) editor on editor.id = a.set_by
  where a.week_start = target_week_start
  order by a.created_at asc;
$function$;

create or replace function public.get_attendance_response_log(target_week_start date)
returns table(id uuid, user_id uuid, week_start date, status text, created_at timestamptz, updated_at timestamptz, set_by uuid, profile jsonb, set_by_profile jsonb)
language sql stable security invoker set search_path = ''
as $function$
  with profile_rows as materialized (
    select p.id, row_to_json(p)::jsonb as profile,
           jsonb_build_object('id', p.id, 'username', p.username) as editor
    from (select id, username, avatar_url, character_name, character_class, is_management, is_admin from public.profiles) p
  )
  select a.id, a.user_id, a.week_start, a.status, a.created_at, a.updated_at, a.set_by,
    p.profile, editor.editor
  from public.attendance a
  left join profile_rows p on p.id = a.user_id
  left join profile_rows editor on editor.id = a.set_by
  where a.week_start >= target_week_start
  order by a.week_start desc, a.created_at asc
  limit 1000;
$function$;

revoke execute on function public.get_attendance_week(date) from public, anon;
grant execute on function public.get_attendance_week(date) to authenticated;
revoke execute on function public.get_attendance_response_log(date) from public, anon;
grant execute on function public.get_attendance_response_log(date) to authenticated;

commit;
