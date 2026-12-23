-- Read the acting user once per attendance row; keep all audit and timestamp semantics.

begin;

CREATE OR REPLACE FUNCTION public.attendance_set_set_by()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  actor_id uuid := auth.uid();
BEGIN
  IF actor_id IS NULL THEN
    NEW.set_by := NULL;
    RETURN NEW;
  END IF;
  IF NEW.user_id IS DISTINCT FROM actor_id THEN
    NEW.set_by := actor_id;
  ELSE
    NEW.set_by := NULL;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$
;

commit;
