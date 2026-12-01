-- AFK-9443, part 6 of AFK-9415's plan. A verdict a delivery's change set
-- needs before it goes, in place of the user's card: on an `ask-data` line
-- what staging didn't prove (a Delivery danger to the Security lead, a
-- destroy or a data store's restart afk asks about to the ops manager), and
-- on an `ask-security` line every change to the Security lead. One row per
-- judge and exact change set (`digest`, of the target and its change set's
-- text), so a fresh evaluation of an identical change set meets its verdict
-- again. `lines` are what the judge reads, as the gate words them; the
-- delivery that asked is `delivery_id`, its asker `asker_job` and
-- `asker_session_id`. A verdict is `approve`, `decline` or `widen`, with the
-- rule it rests on; a widen waits on its trust todo's amendment (its ref
-- kept beside its id, for Releases to name without reading todos), and the
-- role judges again once the user accepts it (`widened_at`). `outcome` is
-- approved, declined or superseded; `told_at` is when the asker heard it.
CREATE TABLE delivery_verdicts (
  id               text PRIMARY KEY,
  product_id       text NOT NULL,
  target           text NOT NULL,
  version          text NOT NULL,
  delivery_id      text NOT NULL,
  judge            text NOT NULL CHECK (judge IN ('security_lead', 'ops_manager')),
  digest           text NOT NULL,
  lines            text NOT NULL,
  asker_job        text,
  asker_session_id text,
  asked_at         timestamptz(3) NOT NULL,
  judge_asked_at   timestamptz(3),
  verdict          text CHECK (verdict IN ('approve', 'decline', 'widen')),
  why              text,
  rule             text,
  judged_by        text,
  judged_at        timestamptz(3),
  widening_trust_id text,
  widening_trust_ref text,
  widened_at       timestamptz(3),
  outcome          text CHECK (outcome IN ('approved', 'declined', 'superseded')),
  settled_at       timestamptz(3),
  note             text,
  told_at          timestamptz(3)
);
CREATE INDEX idx_delivery_verdicts_digest ON delivery_verdicts (product_id, target, judge, digest);
-- One open verdict per judge and change set: two askers at once meet the same row.
CREATE UNIQUE INDEX idx_delivery_verdicts_one_open ON delivery_verdicts (product_id, target, judge, digest) WHERE outcome IS NULL;
CREATE INDEX idx_delivery_verdicts_open ON delivery_verdicts (product_id, asked_at) WHERE outcome IS NULL;
CREATE INDEX idx_delivery_verdicts_product ON delivery_verdicts (product_id, asked_at DESC) WHERE outcome IS NULL OR outcome != 'superseded';
