-- AFK-10238. doc_history reads every version written to a product's own
-- documents in a window, newest first, seeking on (product_id, at,
-- document_id, version), and names the trust todo of each accept version
-- through its amendment, sought on (product_id, document_role,
-- wrote_version). Both indexes are built `CONCURRENTLY` outside any
-- transaction (`productVersionsIndex`, registered in STEP_CODE), since the
-- release before writes both tables.
--
-- An Accept now stamps the version it wrote on its amendment, an edit's and
-- a first draft's as a rewrite's always was. The Accepts before this one get
-- the same stamp, where exactly one version matches: an `accept` version of
-- the product's document of the amendment's role, written by the session
-- that drafted it, in the second before the amendment was settled, which the
-- Accept's own transaction does just after its write. A version two
-- amendments match, or an amendment two versions match, stays unstamped. On
-- 25 Nov 2026 every accepted amendment's version on Dev Squad's hub matched
-- exactly one, within 0.61 s. wrote_version's only other reader takes it on
-- a rewrite alone, and every rewrite already carries it.
-- Expanding: a nullable column the release before writes only on a rewrite,
-- filled where it is null.
WITH pairs AS (
  SELECT a.id AS amendment, v.document_id, v.version
    FROM policy_amendments a
    JOIN document_versions v
      ON v.product_id = a.product_id AND v.role_job = a.document_role AND v.kind = 'accept'
     AND v.writer_session_id IS NOT DISTINCT FROM a.session_id
     AND a.answered_at >= v.at AND a.answered_at < v.at + interval '1 second'
   WHERE a.outcome = 'accepted' AND a.wrote_version IS NULL AND a.notice_at IS NULL
),
one AS (
  SELECT p.amendment, p.version FROM pairs p
   WHERE (SELECT count(*) FROM pairs q WHERE q.amendment = p.amendment) = 1
     AND (SELECT count(*) FROM pairs q WHERE q.document_id = p.document_id AND q.version = p.version) = 1
)
UPDATE policy_amendments a SET wrote_version = one.version
  FROM one
 WHERE a.id = one.amendment AND a.wrote_version IS NULL;
