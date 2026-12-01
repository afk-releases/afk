-- AFK-8391. A role's unattended wakes refused `already-live`, kept by the
-- product, the job and the live session holding the role, so a spell that
-- has stood two hours tells afk's ops manager once (Verification standard
-- rule 2.17). `owner_id` is the wake's owner, always a product, named apart
-- from `product_id` so the lost-tells put-back, which scopes a table with a
-- `product_id` to the told session's product, reaches a spell on any product
-- (`store/findings.ts`). `at_rest` says whether the latest refusal found
-- the holder at rest rather than mid-turn: one mid-turn moves neither
-- `since` nor `last_at`, and the next at rest starts a new spell, so a spell
-- is one unbroken stretch at rest.
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE held_wakes (
  owner_id      text NOT NULL,
  job           text NOT NULL,
  holder        text NOT NULL,
  since         timestamptz(3) NOT NULL,
  last_at       timestamptz(3) NOT NULL,
  label         text NOT NULL,
  holder_status text NOT NULL,
  at_rest       boolean NOT NULL,
  refusals      integer NOT NULL,
  woken_role    text,
  woken_at      timestamptz(3),
  PRIMARY KEY (owner_id, job, holder)
);
