<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Document versions" (b597999d-5114-48fb-9f17-5ecde169030a); change it there. -->

# Document versions

Every write to a document keeps a version of it (AFK-1969), so what a write replaced is never lost and which text an acceptance accepted can always be read back.

## The table

`document_versions` holds one row per write, keyed `(document_id, version)`. Version *n* is the document as it stood after write *n*.
- **kind:** the write: `create`, `edit`, `move`, `accept`, `unaccept`, `delete` or `purge` (below). A `found` version is the text a write found where no version held it (below). A reader takes a kind it doesn't know as it comes.
- **title and folder** in full.
- **the text:** either a full snapshot in `content` or a delta from the version before in `delta`, never both. `chain` is the length of the deltas since the last snapshot, and `sha` the md5 of the text the version rebuilds to.
- **who:** `writer_session_id`, the session that wrote it, and on an accept `person_id` and `person_name`, whose yes it carries; from the `hub` delivery that carried AFK-14492's change at 10:47 UTC on 22 Dec 2026, the `edit` version an artefact's Take it in writes carries them too, naming the person who pressed it.
- **the owner columns as they were at that write** (`product_id`, `client_id`, `todo_id`, `session_id`, `role_job`, `record`, `plan`), each referencing its owner `ON DELETE CASCADE`. Nothing references `documents`, so a deleted document's versions stay under the owner it last had, and go only when that owner goes or an Admin purges them.
- **added** and **removed**, the characters the write put in and took out, and **at**.

`documents.version` is the number of a document's newest version, and `documents.accepted_version` the version its last acceptance accepted. `accepted_by_person_*` on the document is still the last acceptance.

## Writing

Every writer leaves its version in the same statement as the write (`store/doc-versions.ts`): `createDoc`, `updateDoc`, `moveDoc`, `setDocAccepted`, `deleteDoc`, and the amendment accept in `store/amendments.ts`.
- **The number** comes from `documents.version`, which the write bumps itself. Two writes at once take two numbers, in the order the row lock gives them.
- **The text.** A write that changes the text lands only while the document still holds the text it is versioned against (a compare-and-swap). So the delta is always taken against the text the write replaced. `updateDoc` takes `read`, the text a tool read, and re-reads and retries where it has moved; `ifContent` is still the caller's own compare-and-swap, as `edit_doc` uses it. Given neither, `updateDoc` reads first, at one more statement. A write that keeps the text (a move, an accept, a delete) writes a delta that keeps it all.
- **The delta** (`doc-delta.ts`) is a line diff, each changed run trimmed to the characters that differ: a positive number keeps that many characters, a negative one drops that many, and a string is put in. A version is written as a snapshot once its delta would take the chain to the text's length, so a read rebuilds from at most about twice the text.
- **What a write found.** Where the text before a write doesn't hash to the newest version's `sha`, the write first keeps that text as a `found` version, numbered just before its own. That happens to a document from before AFK-1969, which has no versions, and to one the release before wrote during a roll, which leaves none. History begins at each document's first write after AFK-1969 landed: nothing was backfilled.
- **The amendment accept** writes one `accept` version, with the edited text, the drafting session and the person. From the `hub` delivery that carried AFK-10238's change at 12:12 UTC on 26 Nov 2026, it stamps that version on the amendment's `wrote_version`, whatever the amendment's kind, and that delivery's migration backfilled past Accepts where exactly one version matched; until then only a rewrite's Accept stamps it. A write outside a transaction that moved the policy since the accept read it fails the accept, and nothing is written.

`document_edits` still records each session's edits and moves (AFK-233), and `docsTouchedBy` reads it.

## Reading

- **Store:** `listDocVersions` lists a document's versions, newest first, a page at a time. `listTodoVersions` lists the versions a todo's sessions wrote, by `writer_session_id`. From the `hub` delivery that carried AFK-10238's change at 12:12 UTC on 26 Nov 2026, `listProductVersions` lists the versions written under a product, its role documents' included, in a window of `at`, each `accept` naming the trust todo of the amendment whose `wrote_version` it is. It seeks `idx_document_versions_product_at` on `(product_id, at, document_id, version)`, and the amendment through `idx_policy_amendments_wrote`. Both listings across documents then order by those three, all descending, and page by a cursor of the last row's three (`next`), so a version sharing the millisecond of a page's last row is neither skipped nor repeated; versions of two documents in one millisecond come by document id, not by which was written first. Until then there is no product listing, and `listTodoVersions` pages by `at` alone, skipping a version that shares the millisecond of a page's last row. `getDocVersion` rebuilds one version from the newest snapshot at or before it, in one statement. `latestDocVersion` gives the newest version.
- **Sessions:** `read_doc` takes `version`, and says where a deleted document's versions are. `doc_history` lists by document or by todo, and, from the `hub` delivery that carried AFK-10238's change at 12:12 UTC on 26 Nov 2026, by product over a window (`since`, `until`, `product_id`: a product's own documents and its role documents, never a todo's or a session's). It diffs any two versions, cut at 40,000 characters (`tools/doc-history.ts`). A Verify is served it too (`VERIFY_SURFACE`, AFK-1971), to read a Do's document edits by todo.
- **In SQL.** On product afk, `query_history` reads `content` and `delta` whole (the platform role), so one recursive statement rebuilds every version, and each delta can be read where it sits, with the heading above it and the session that wrote it, which a `doc_history` diff of whole paragraphs doesn't show. Each rebuilt text's `md5` equals the version's `sha`, so a rebuild checks itself. Start from version 1 or from any snapshot:

```sql
with recursive r(v, txt) as (
  select version, content from document_versions where document_id = '<doc>' and version = 1
  union all
  select d.version, case when d.content is not null then d.content when d.delta is null then r.txt else
    (select string_agg(case when jsonb_typeof(e.op) = 'string' then e.op #>> '{}'
       when (e.op #>> '{}')::int >= 0 then substring(r.txt from (e.src + 1)::int for (e.op #>> '{}')::int) else '' end, '' order by e.ord)
     from (select x.op, x.ord, coalesce(sum(case when jsonb_typeof(x.op) = 'number' then abs((x.op #>> '{}')::int) else 0 end)
       over (order by x.ord rows between unbounded preceding and 1 preceding), 0) as src
       from jsonb_array_elements(d.delta::jsonb) with ordinality as x(op, ord)) e) end
  from r join document_versions d on d.document_id = '<doc>' and d.version = r.v + 1)
select r.v, md5(r.txt) = d.sha as rebuilt from r join document_versions d on d.document_id = '<doc>' and d.version = r.v;
```

  To read one version's change, join `r` at `v = n - 1` to version *n*. An `edit_doc` that replaces one string writes a delta of one hunk, so its first number is where the change starts in that text.
- **People:** a document's History tab (AFK-1974, `DocHistory.tsx`) reads `GET /api/docs/history?id=` (a page of 20, `before` a version number, remembered per URL since every open document reads it on each nudge for the tab's count) and `GET /api/docs/version?id=&version=` (its diff against `from`, the version before by default, as `diffParts` in `doc-diff.ts` cuts it into hunks and folds; with `read`, its text whole). Both are gated at the document as it stands, and each reader is sent only the versions written at a scope they hold a role at (`seesVersion` in `doc-history-view.ts`), a version they can't see being `{ hidden: true }`. A deleted document is a 404 there, since no screen opens one.
- **Reach.** Each version is read under the reach of the owner it was written under, never the document's owner now. So text written before a document moved away from a product stays that product's, and a deleted document's versions read under its last owner. A document grant opens only the versions written under the owner the document has now.
- **Redaction.** The text goes through the rules transcripts are read through: each version's rebuilt text whole, and each side of a diff before it is diffed and cut, never a delta alone, so a secret two writes put together still reads redacted. A secret that reaches a document is rotated (the Security lead, 3 Nov 2026).
- **Purging** (AFK-6802). An Admin at All clients purges a deleted document's versions on Settings › *Purge a deleted document* (`DocPurgeCard.tsx`, `/api/doc-purge`, `doc-purge.ts`), for text that should never have been written there, such as another client's data a session copied into its own documents. The route takes a person alone: every caller the gate took for a machine, a session's runner or a driver among them, is refused, and on a hub anyone but an Admin at All clients. It refuses a document that still exists, so it is deleted first. `purgeDocVersions` deletes every version in one statement and writes a `purge` version at the next number, under the last owner, with empty text and the person in `person_id` and `person_name`: the tombstone. `read_doc` with `version` and `doc_history` then refuse the document, naming who purged it and when to a caller who reaches its last owner, and the reach refusal to anyone else; `read_doc` without `version` says only that it was deleted and an Admin has since purged its versions. Audit records the purge under Purges, at the last owner's product or client.
- **History roles.** `history-grants.sql` names `document_versions` in `scoped`. Its row policy reads each version's own owner columns. The scoped role is granted every column but `content` and `delta`, so other products' sessions read a version's text only through the tools; the platform role reads it whole.

## Size

Measured on the hub on 26 Nov 2026 (AFK-5241), over the 20.5 days since the first version at 11:33 UTC on 5 Nov:
- **On disk:** 33.2 MB in all, made of 18.1 MB of table, 11.1 MB of TOAST and 4.0 MB of indexes.
- **Rows:** 23,881. Of those, 483 are `found` versions of text from before AFK-1969, and 644 are snapshots.
- **Text written since landing** (the `found` rows left out): 18.8 M characters, or about 27 M characters a month. In the last 7 days it was 6.8 M characters, across 8,279 versions.

Projected from the 20.5 days, the table grows by about 48 MB a month, the `found` rows' one-off text included. That is within the plan's bound of 100 MB.
