-- AFK-9810. A connection is its client's, and each product's use of it is a
-- row of its own. `connections` gains `client_id` and `reach`, the place
-- the connection reaches (a GitHub owner, a git host's origin, or on GitHub
-- an owner's URL, an Atlassian site), and `name`, what a person renamed it
-- to. `connection_uses` holds each use: what it is for, its scope inside the
-- reach, and the product it serves, or every product of the client where
-- `product_id` is null. Each connection a product held moves to the client
-- that owns the product, as a connection with one use whose scope is its
-- place. The key stays where it was, under the client's path already.
-- Expanding: `product_id`, `kind` and `place` stay as the release before
-- reads and writes them, and a row this release writes has no product, so
-- that release's reads by product never meet one. A row the release before
-- writes while a delivery rolls is adopted by the triggers below, as the
-- fill adopts the rows standing now.
-- contracts: 1 the triggers refuse no write any release makes: they only fill client_id and reach, which no release before this one reads, and add a use ON CONFLICT DO NOTHING
ALTER TABLE connections ADD COLUMN client_id text;
ALTER TABLE connections ADD COLUMN reach text;
ALTER TABLE connections ADD COLUMN name text;
ALTER TABLE connections ALTER COLUMN product_id DROP NOT NULL;

CREATE TABLE connection_uses (
  id              text PRIMARY KEY,
  connection_id   text NOT NULL,
  product_id      text,
  purpose         text NOT NULL CHECK (purpose IN ('import', 'land', 'mirror', 'tracker', 'wiki', 'deliver', 'read')),
  scope           text NOT NULL,
  public          boolean NOT NULL DEFAULT false,
  issues_seen_at  timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_connection_uses_connection ON connection_uses (connection_id);
-- A product reads one code host, one tracker and one wiki.
CREATE UNIQUE INDEX idx_connection_uses_product ON connection_uses (product_id, purpose) WHERE purpose IN ('mirror', 'tracker', 'wiki');

-- The place a connection reaches, read from a place the release before wrote:
-- GitHub's owner, an Atlassian site, a git host's origin, or on github.com an owner's URL.
CREATE FUNCTION afk_connection_reach(tool text, place text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN tool = 'git' AND place ~* '^https://github\.com/' THEN 'https://github.com/' || substring(place from '^https://github\.com/([^/,[:space:]]+)')
    WHEN tool = 'git' THEN substring(place from '^[a-z]+://[^/,[:space:]]+')
    ELSE split_part(split_part(place, ',', 1), '/', 1)
  END
$$;

-- The cold fill: every connection a product holds now.
UPDATE connections c SET client_id = p.client_id, reach = afk_connection_reach(c.tool, c.place)
  FROM products p WHERE p.id = c.product_id AND c.client_id IS NULL;
INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public, issues_seen_at, created_at)
  SELECT id, id, product_id, CASE kind WHEN 'code' THEN 'mirror' ELSE kind END, place, public, issues_seen_at, created_at
  FROM connections WHERE product_id IS NOT NULL
  ON CONFLICT DO NOTHING;

-- Keys after the fill, then the triggers.
ALTER TABLE connections ADD CONSTRAINT connections_client_id_fkey FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE NOT VALID;
ALTER TABLE connection_uses ADD CONSTRAINT connection_uses_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE CASCADE;
ALTER TABLE connection_uses ADD CONSTRAINT connection_uses_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE;

-- A connection the release before writes for a product is its client's, with one use.
CREATE FUNCTION afk_connection_adopt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.client_id := (SELECT client_id FROM products WHERE id = NEW.product_id);
  NEW.reach := afk_connection_reach(NEW.tool, NEW.place);
  RETURN NEW;
END $$;

CREATE FUNCTION afk_connection_adopt_use() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public, issues_seen_at, created_at)
  VALUES (NEW.id, NEW.id, NEW.product_id, CASE NEW.kind WHEN 'code' THEN 'mirror' ELSE NEW.kind END, NEW.place, NEW.public, NEW.issues_seen_at, NEW.created_at)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE TRIGGER connections_adopted BEFORE INSERT ON connections
  FOR EACH ROW WHEN (NEW.product_id IS NOT NULL AND NEW.client_id IS NULL)
  EXECUTE FUNCTION afk_connection_adopt();
CREATE TRIGGER connections_adopted_use AFTER INSERT ON connections
  FOR EACH ROW WHEN (NEW.product_id IS NOT NULL)
  EXECUTE FUNCTION afk_connection_adopt_use();

-- The warm fill: what was written between the cold fill and the triggers.
UPDATE connections c SET client_id = p.client_id, reach = afk_connection_reach(c.tool, c.place)
  FROM products p WHERE p.id = c.product_id AND c.client_id IS NULL;
INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public, issues_seen_at, created_at)
  SELECT id, id, product_id, CASE kind WHEN 'code' THEN 'mirror' ELSE kind END, place, public, issues_seen_at, created_at
  FROM connections WHERE product_id IS NOT NULL
  ON CONFLICT DO NOTHING;
