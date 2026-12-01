-- afk's go-ahead check (AFK-10942) is no exploration: it is listed apart, as
-- a Verify and a click op's driver are (`OFF_EXPLORATIONS` in
-- domain/sessions.ts, which `exploration-standings.test.ts` pins this
-- function to). No session of the job exists before this release, so no row
-- moves.
-- contracts: 20261201000420 the function reads fewer sessions as explorations, and only those of a job no release before this one starts, so no write the release before makes is refused and no row it reads moves
CREATE OR REPLACE FUNCTION afk_explores(altitude text, mode text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT altitude IN ('product', 'client')
     AND (mode IS NULL OR mode NOT IN ('product_manager', 'ux_manager', 'tech_lead', 'ops_manager', 'security_lead', 'delivery_lead', 'architect', 'verify', 'click_op', 'go_ahead'))
$$;
