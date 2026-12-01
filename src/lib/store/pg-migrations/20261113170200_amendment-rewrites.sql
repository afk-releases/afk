-- A rewrite (AFK-6983): an amendment that replaces a signed document whole,
-- its old_string empty and its new_string the whole new text.
-- rewrites_version is the accepted version it was drafted against, and its
-- Accept writes only while that version is still the accepted one;
-- wrote_version is the version its Accept wrote. Both null on an edit and a
-- first draft. Expanding: columns the release before neither reads nor writes.
ALTER TABLE policy_amendments ADD COLUMN rewrites_version integer;
ALTER TABLE policy_amendments ADD COLUMN wrote_version integer;
