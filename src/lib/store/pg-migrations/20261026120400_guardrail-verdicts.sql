-- AFK-2863 (AFK-2835's plan, ADR 0081 as amended 26 Oct 2026): the Security
-- lead's verdict on a held guardrail change is final. `rule` is the section
-- of its Security standard a verdict rests on. A `widen` verdict waits on the
-- Security standard amendment its trust todo carries (`widening_trust_id`);
-- `widened_at` is when that amendment was accepted, from when the change is
-- judged again.
ALTER TABLE guardrail_holds ADD COLUMN rule text;
ALTER TABLE guardrail_holds ADD COLUMN widening_trust_id text;
ALTER TABLE guardrail_holds ADD COLUMN widened_at timestamptz(3);

-- A recommendation an open hold carries was recorded under the old flow: a
-- decline waiting for a person, or an approve the change's own writer may
-- have given. Cleared, so a fresh session of the role judges it again.
UPDATE guardrail_holds SET recommendation = NULL, recommendation_why = NULL, recommended_at = NULL, recommendation_asked_at = NULL
  WHERE outcome IS NULL;

-- The approval switch goes: its settings, and any held setting asking for it.
DELETE FROM settings WHERE key LIKE 'guardrail-auto:%';
DELETE FROM held_settings WHERE what = 'guardrail_auto' AND settled_at IS NULL;
