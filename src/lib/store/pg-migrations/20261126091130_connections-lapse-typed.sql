-- AFK-10616. Whether a connection's lapse is a date a person typed, rather
-- than an instant its provider gave. A typed date is kept in lapses_at as
-- midnight UTC of that date, as before, so the expiry register reads what it
-- did; a page reads it as that calendar date wherever its reader is, where a
-- provider's instant reads in the reader's zone. GitHub's expiry header can
-- give midnight UTC too, so the value alone can't say which.
--
-- Additive: the release before writes no value, and false reads its lapses
-- as instants, as it reads them itself.
ALTER TABLE connections ADD COLUMN lapse_typed boolean NOT NULL DEFAULT false;
