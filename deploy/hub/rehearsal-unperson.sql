-- The person a door sign-in made on a rehearsal copy of the board before its
-- Admin's /link (AFK-1939): the chart's Admin, signed in with the door's
-- issuer, holding none of the Mac's own identities. Removed whole, so the
-- Admin's next door sign-in is a first one again and /link can redeem.
--
-- Run only by deploy/hub/rehearsal-unperson.sh, which passes the psql
-- variable :'subject', the chart Admin's subject (its `admins` value). It
-- prints only psql's row counts. It reads no row's content.
--
-- It refuses, and changes nothing, unless exactly one such person exists and
-- it holds nothing but its sign-in: no session, todo, grant, setting write,
-- link code, held setting, question or account. A refusal is an error whose
-- text says which. Each refusal's text reads the table, so Postgres can't
-- fold its cast into a constant and raise it when the CASE is false.
BEGIN;

CREATE TEMP TABLE door_person ON COMMIT DROP AS
  SELECT DISTINCT i.person_id AS id FROM person_identities i
  WHERE i.subject = :'subject' AND i.issuer NOT IN ('tailnet', 'mac')
    AND NOT EXISTS (SELECT 1 FROM person_identities j WHERE j.person_id = i.person_id AND j.issuer IN ('tailnet', 'mac'));

SELECT CASE WHEN (SELECT count(*) FROM door_person) <> 1
  THEN ('refused: ' || (SELECT count(*) FROM door_person) || ' door-made people match, not exactly one')::int END;

SELECT CASE WHEN EXISTS (SELECT 1 FROM sessions WHERE owner_person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM todos WHERE creator_person_id IN (SELECT id FROM door_person) OR owner_person_id IN (SELECT id FROM door_person) OR closed_by_person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM role_grants WHERE person_id IN (SELECT id FROM door_person) OR granted_by_person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM setting_writes WHERE person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM person_link_codes WHERE person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM held_settings WHERE asked_by_person_id IN (SELECT id FROM door_person) OR settled_by_person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM deferred_questions WHERE person_id IN (SELECT id FROM door_person))
    OR EXISTS (SELECT 1 FROM accounts WHERE holder_person_id IN (SELECT id FROM door_person))
  THEN ('refused: the door-made person holds more than its sign-in (' || (SELECT count(*) FROM door_person) || ' matched)')::int END;

-- Its sign-in, its groups and what it marked read, then the person.
DELETE FROM inbox_reads WHERE person_id IN (SELECT id FROM door_person);
DELETE FROM person_groups WHERE person_id IN (SELECT id FROM door_person);
DELETE FROM person_identities WHERE person_id IN (SELECT id FROM door_person);
DELETE FROM people WHERE id IN (SELECT id FROM door_person);

COMMIT;

-- What is left, as counts.
SELECT
  (SELECT count(*) FROM people) AS people,
  (SELECT count(*) FROM person_identities WHERE subject = :'subject') AS admin_identities,
  (SELECT count(*) FROM person_link_codes WHERE redeemed_at IS NULL AND expires_at > now()) AS unspent_link_codes;
