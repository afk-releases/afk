-- Relationships between products of one client (AFK-2428, P3 of AFK-2399's
-- plan): what a provider gives a consumer, recorded only by an accepted
-- Architecture amendment. One row per provider, consumer and kind, so a
-- write naming the same three edits it. `evidence` is a JSON array of path
-- globs in the provider's repos, `roles` the JSON array of role jobs
-- consulted on it, `recorded_by` the product whose architect wrote it, and
-- `amendment_id` the amendment whose Accept last wrote it. A removal deletes
-- the row; the accepted amendment stays its record.
CREATE TABLE product_relationships (
  id                       text PRIMARY KEY,
  provider_id              text NOT NULL REFERENCES products(id),
  consumer_id              text NOT NULL REFERENCES products(id),
  kind                     text NOT NULL CHECK (kind IN ('api','data','hosting','access','other')),
  crosses                  text NOT NULL,
  contract                 text NOT NULL DEFAULT '',
  evidence                 text NOT NULL DEFAULT '[]',
  roles                    text NOT NULL DEFAULT '[]',
  recorded_by              text NOT NULL REFERENCES products(id),
  amendment_id             text,
  accepted_at              timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  accepted_by_person_id    text,
  accepted_by_person_name  text,
  CHECK (provider_id <> consumer_id),
  UNIQUE (provider_id, consumer_id, kind)
);
CREATE INDEX idx_product_relationships_consumer ON product_relationships (consumer_id);

-- The relationship writes an Architecture amendment carries, applied by its
-- Accept in the same transaction as its text; '[]' on every other amendment.
ALTER TABLE policy_amendments ADD COLUMN relationship_writes text NOT NULL DEFAULT '[]';
