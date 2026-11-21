-- 064: claim free-ticket seats atomically.
--
-- Free checkout used to read `available - sold`, insert the tickets, then add
-- to `sold`. Claims arriving at the same moment all passed the check before
-- any of them counted, so a free tier could give out more than its limit
-- (The 104th Day of Summer: 205 of 200, 101 of 100). claim_tier_seats checks
-- and counts in one UPDATE, so the row lock makes claims queue up and the
-- last one past the limit is refused. release_tier_seats undoes a claim when
-- the tickets then fail to save.

CREATE OR REPLACE FUNCTION public.claim_tier_seats(p_tier_id uuid, p_amount integer)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_event uuid;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN false;
  END IF;

  UPDATE ticket_tiers
     SET sold = sold + p_amount
   WHERE id = p_tier_id
     AND sold + p_amount <= available
  RETURNING event_id INTO v_event;

  IF v_event IS NULL THEN
    RETURN false;
  END IF;

  UPDATE events SET total_sold = total_sold + p_amount WHERE id = v_event;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_tier_seats(p_tier_id uuid, p_amount integer)
RETURNS void
LANGUAGE sql
AS $$
  WITH updated AS (
    UPDATE ticket_tiers
       SET sold = GREATEST(0, sold - p_amount)
     WHERE id = p_tier_id
    RETURNING event_id
  )
  UPDATE events
     SET total_sold = GREATEST(0, total_sold - p_amount)
   WHERE id = (SELECT event_id FROM updated);
$$;
