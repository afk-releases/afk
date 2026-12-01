-- AFK-11819. A client's allow-list, beside each product's (egress_entries):
-- one row per host and port, its mode, rules and credential bindings as
-- `spec` as a product's are, written only on the approve of the Security
-- lead of the product whose session proposed it. It reaches every product
-- of the client and the client's own sessions, and puts in only the
-- client's own credentials.
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE client_egress_entries (
  client_id  text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  host       text NOT NULL,
  port       integer NOT NULL DEFAULT 443,
  spec       text NOT NULL,
  why        text NOT NULL DEFAULT '',
  added_by   text NOT NULL,
  created_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL,
  PRIMARY KEY (client_id, host, port)
);
