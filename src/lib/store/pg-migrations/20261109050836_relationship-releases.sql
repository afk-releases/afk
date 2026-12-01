-- Contracts on an unmanaged product, watched (AFK-2660, U12 of AFK-2418's
-- plan). Each is JSON, null where the relationship's contract isn't
-- watched: `release` which ref of the provider's mirrored repo counts as a
-- release (its repo, `main` or `tags` with a glob), written by an accepted
-- Architecture change; `pin` the release the consumer is on, written by
-- that change and moved by the consumer's architect; `watch` what the
-- contract sweep last read and the release it last woke the consumer's
-- architect for; `release_read` what that architect said a release means.
ALTER TABLE product_relationships ADD COLUMN release text;
ALTER TABLE product_relationships ADD COLUMN pin text;
ALTER TABLE product_relationships ADD COLUMN watch text;
ALTER TABLE product_relationships ADD COLUMN release_read text;
