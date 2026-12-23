-- Reuse the eligible players for all five boards in one execution.
-- Preserve the existing score formulas, rank ordering, filters, and RPC permissions.

begin;

CREATE OR REPLACE FUNCTION public.get_kpi_public_board(target_week_start date)
 RETURNS TABLE(board_name text, board_emoji text, board_label text, board_subtitle text, rank_no integer, user_id uuid, username text, character_name text, character_class text, role_tag text, visible_score numeric)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
  WITH eligible AS MATERIALIZED (
    SELECT e.user_id, p.username, p.character_name, p.character_class, e.role_tag,
      e.damage_dealt, e.kills, e.assists, e.damage_taken, e.deaths,
      e.siege_damage, e.resources_gathered, e.healing_done, e.ally_revives
    FROM public.kpi_weekly_entries e
    JOIN public.profiles p ON p.id = e.user_id
    WHERE e.week_start = target_week_start AND NOT p.is_test_account
  )
  SELECT * FROM (
    SELECT 'board_glass_cannon', '🔥', 'Glass Cannon', 'Highest raw damage + kill output',
      ROW_NUMBER() OVER (ORDER BY (e.damage_dealt*0.35+e.kills*25000+e.assists*3000) DESC),
      e.user_id, e.username, e.character_name, e.character_class, e.role_tag,
      FLOOR(e.damage_dealt*0.35+e.kills*25000+e.assists*3000)
    FROM eligible e
    LIMIT 20
  ) t1
  UNION ALL
  SELECT * FROM (
    SELECT 'board_game_changer', '🛡️', 'Game Changer', 'Tank front-line impact [TANK ONLY]',
      ROW_NUMBER() OVER (ORDER BY (e.damage_taken*0.35+e.assists*200-e.deaths*3000) DESC),
      e.user_id, e.username, e.character_name, e.character_class, e.role_tag,
      FLOOR(e.damage_taken*0.35+e.assists*200-e.deaths*3000)
    FROM eligible e
    WHERE e.role_tag='ROLE_TANK'
    LIMIT 20
  ) t2
  UNION ALL
  SELECT * FROM (
    SELECT 'board_gatebreaker', '🏰', 'Gatebreaker', 'Highest structure destruction output',
      ROW_NUMBER() OVER (ORDER BY (e.siege_damage*0.15+e.kills*10000+e.assists*3000) DESC),
      e.user_id, e.username, e.character_name, e.character_class, e.role_tag,
      FLOOR(e.siege_damage*0.15+e.kills*10000+e.assists*3000)
    FROM eligible e
    LIMIT 20
  ) t3
  UNION ALL
  SELECT * FROM (
    SELECT 'board_logistics_master', '📦', 'Logistics Master', 'Resource supply & survival',
      ROW_NUMBER() OVER (ORDER BY (e.resources_gathered*1400+e.damage_taken*0.04+e.assists*2000) DESC),
      e.user_id, e.username, e.character_name, e.character_class, e.role_tag,
      FLOOR(e.resources_gathered*1400+e.damage_taken*0.04+e.assists*2000)
    FROM eligible e
    LIMIT 20
  ) t4
  UNION ALL
  SELECT * FROM (
    SELECT 'board_resilient_guardian', '💚', 'Resilient Guardian', 'Crucial revives & sustained healing',
      ROW_NUMBER() OVER (ORDER BY (e.healing_done*0.3+e.ally_revives*60000+e.assists*2000) DESC),
      e.user_id, e.username, e.character_name, e.character_class, e.role_tag,
      FLOOR(e.healing_done*0.3+e.ally_revives*60000+e.assists*2000)
    FROM eligible e
    LIMIT 20
  ) t5;
$function$
;

revoke execute on function public.get_kpi_public_board(date) from public, anon;
grant execute on function public.get_kpi_public_board(date) to authenticated;

commit;
