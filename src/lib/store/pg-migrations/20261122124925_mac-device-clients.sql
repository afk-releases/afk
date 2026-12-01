-- AFK-4143. The client each till and printer on a Mac serves, as a person
-- set it on Settings › Macs. Keyed by the Mac, the device's kind and its
-- name as `printerKey` reads it: a name is the only identity a device has,
-- and a person chose it on one Mac, so the same name on another Mac is
-- another device until someone sets it there. No row is a device nobody
-- assigned. A client or a Mac that goes takes its rows with it, so a device
-- whose client has gone reads unassigned.
--
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE mac_device_clients (
  mac_id     text NOT NULL REFERENCES macs(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('till', 'printer')),
  device_key text NOT NULL,
  client_id  text NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  set_at     timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (mac_id, kind, device_key)
);
