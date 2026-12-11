<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0046 The Ops policy changes only on the user's card, and acceptance is a stamp" (7738164e-694d-48bc-9ca9-b89447e821ed); change it there. -->

# 0046 The Ops policy changes only on the user's card, and acceptance is a stamp

Status: accepted, 2026-10-01 (AFK-437, part A2 of AFK-435's plan, Proposal: the ops manager on a product with production, Decided items 4, 5, 11 and 12). Amends [0016](0016-trust-reaches-the-classifier-at-spawn-and-a-sessions-change-to-it-waits-on-a-card.md) and builds on [0043](0043-a-role-owns-its-documents-off-the-tree.md). Its trust half is superseded by AFK-1010 ([ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md)): see *Amended 2026-11-11* below. The card and the stamp stand.

## Decision

The ops manager's document was called the Mandate. It is now the **Ops policy**: `ROLE_DOCS.ops_manager` is `["Ops policy"]`, named once as `OPS_POLICY_TITLE`. It is the standard the ops manager judges promotions and questions against.

**Only the user changes it.** Every write to the policy parks on the user's permission card, word for word, under `OPS_POLICY_TOOL` (`mcp__harness__ops_policy`). That covers `create_doc` of the role's document under that title, `update_doc` (body, title or folder), `edit_doc`, `move_doc`, `delete_doc`, and a rename onto or off the title. The ops manager's own writes park too, through `approveProposal`: a No writes nothing and returns the reason, and an interrupt counts as a No. If the policy changed while the card was waiting, the write is refused. A surface with no card to raise cannot write the policy at all. Since AFK-687 an edit or update in a turn the user did not start raises no card on any product: it is refused, pointing at `file_trust`, and the user answers the amendment in the Inbox (below).

**Acceptance is a stamp, not prose.** `documents.accepted_at` (migration 65) is stamped by the write the card let through, so it always dates the body that stands. It is null on every other document, and it is cleared when a rename or a move stops a document being the policy. Beside it, `accepted_by_person_id` and `accepted_by_person_name` name the person whose yes let that write through. Both a card's yes (`setDocAccepted`, since AFK-2050) and an Inbox Accept of an amendment write them, null where no person answered, so an earlier acceptor never stands beside a later date. Every policy write is a card, so the policy's history is its history of accepted writes. Since AFK-1969 that history is its versions: each stamp is an `accept` version naming the person, with the text it accepted, and `documents.accepted_version` names the one that stands ([Document versions](../architecture/postgres-store/document-versions.md)). Migration 65 renamed two client products' Mandates and stamped both accepted 2026-09-23, the day the user accepted them, as written. Their bodies were left exactly as accepted, and each ops manager rewords "Mandate" through its own first card.

**The stamp is what code reads.** What the accepted policy names is read by code, not projected for an LLM: delivery chains' `deliver:` lines ([0064](0064-a-delivered-environment-changes-only-through-a-delivery-judged-in-code-by-the-ops-policys-deliver-lines.md)), the ops-schedule block, and the tools and allow-lists the policy names. Acceptance is the stamp they look for (the ops-schedule block, for one, reads the policy only while it carries `acceptedAt`), never a sentence of prose.

**Other sessions ask; they never write.** 0043's write gate stays. When it refuses the policy, the refusal tells the session where to go: ask the ops manager, with an `ask_questions` question of kind `ops` or a loose end. The ops manager brings that to the user as a recommendation to amend the policy. Refusals on other roles' documents name their role and kind the same way.

## Amended 2026-10-05: on a product that holds a sitting, the stage is where acceptance happens (AFK-526)

Part 2 of the needs-at-the-sitting plan. The user's yes still writes the policy and stamps `accepted_at`, but where it is given depends on the product:

- **A product that holds a sitting** (`product_manager` on). The ops manager drafts an amendment on a trust todo, through `file_trust` or `draft_amendment`, as an exact edit: `old_string` → `new_string`, edit_doc's contract. The edit is checked against the accepted policy and stored in `policy_amendments` (migration 73), out of reach of any body an agent can rewrite. At most one is pending per trust todo, and a redraft supersedes the one before and withdraws its slide.
  - **The hand-off is the platform's.** `handAmendments` puts each pending amendment on the open deck as an `amendment` slide: when the cadence sweep starts a deck, when a sitting is opened, and at drafting where an unheld deck exists. It needs no agent.
  - **On the stage**, Accept applies the edit word for word, recorded under the drafting session, and stamps `accepted_at`. A policy that moved since drafting is refused, with nothing written (`refused`). Reject and Redirect record the user's line.
  - **The ops manager is handed every answer** (`tellOpsOfAmendments`), as a message or an unattended wake. For what was accepted, that carried `OPS_POLICY_TRUST_TASK` and closing the trust todo; since AFK-1010 it says the policy was written and to close the trust todo. Otherwise it redrafts, or closes the trust todo `wont_do`.
  - **The product manager neither edits, withdraws nor answers an amendment slide.** It only orders the slide or holds it over.
  - **The doc tools' card is refused** for an edit, update, move or delete of the policy, unless the user is in that session (`policyCardRefusal`): they started it, it was woken attended, or they have messaged it. Creating a policy from nothing keeps the card.
- **A product with no sitting** keeps the card exactly as above.

The card's remaining route on a sitting product, the ops manager's own interrupt, is AFK-528's.

**Amended by AFK-687 (10 Oct 2026).** No amendment goes on a deck any more, and the sitting/no-sitting split above is gone. See "Amended 2026-10-10: every amendment is answered in the Inbox (AFK-687)" below.

## Amended 2026-10-08: a one-off act is the Do's question, not an amendment (AFK-578)

Part F of AFK-572's plan. The policy still changes only on the user's yes. But a Do's consent to one act the policy does not cover is no longer turned into an amendment.

- **What changed.** On a sitting product, the ops manager used to `file_trust` an amendment for an uncovered act, and the Do parked on it. That is how two Dos on a client's product came to hand the user a runbook of the Do's own job. Now the ops manager forwards the consent question. Since AFK-665 the forward comes back to the Do, which asks it again `for_user` in its own words, naming the ops manager and carrying its why ([0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md)). That reaches the user as the Do's stored card in the Inbox, on every product since AFK-687, and their yes authorises that one command (`OPS_CONSENT_MOVES`).
- **Why that authorises.** AFK-577 measured that the sitting answer, as `sittingAnswersMessage` delivers it, reaches the classifier as the user's words. The stored card's answer is relayed in the shape AFK-588 measured ("The user answered on its card what you put to them on <ref>: …"). It cleared 12 of 12 on a revived Do, against 2 of 11 with no answer. The earlier premise, "a slide that authorises nothing", was never measured.
- **Trust still grows only through the policy.** The forward's why names the amendment that would cover the act. An act that recurs is trust the readiness check files, with `file_trust`, for the work that needs it. `file_trust`'s required `for` keeps an amendment tied to work, so none is filed for a one-off yes.
- **Unchanged.** No answer authorises a production act; that stays a named production action only the ops manager starts ([0049](0049-a-production-action-is-a-run-only-the-ops-manager-starts-gated-in-code.md)), since AFK-991 a declared tool only it may call on prd. A wall is still `file_ask`.

## Amended 2026-10-10: every amendment is answered in the Inbox (AFK-687)

5d4a18a. The sitting now carries demos, the roadmap and designs. The policy still changes only on the user's yes, and Accept still applies the edit word for word and stamps `accepted_at`. Only where the yes is given has changed.

- **No deck.** `handAmendments` is gone, and no amendment goes on a deck. The user answers a pending amendment in the Inbox, through AFK-685's route `POST /api/products/:id/amendments/:amendmentId` (`settlePendingAmendment`), and `tellOpsOfAmendments` hands the ops manager the answer as before. A redraft reaches the user's Inbox.
- **Every product.** `file_trust` and `draft_amendment` work on every product. The "only on a product that holds a sitting" refusal (`requireSitting`) is gone. `draftOnTrust` returns the amendment only.
- **No unattended policy write holds a session.** `policyCardRefusal` refuses an unattended edit or update of the policy on every product and points at `file_trust`. A turn the user started keeps its card. **Amended by AFK-3547 (29 Oct 2026, ADR 0103):** a `create` no longer keeps its card anywhere. It is a first draft, an amendment that creates the policy, waiting in the Inbox whoever is in the conversation. So `pendingPermission` holds a policy card only while the user is watching. On 9 Oct AFK-594's write for AFK-646 held its session from 22:24 to 07:33.
- **Past decks.** `amendment` joined `NEVER_CARRIED_KINDS`, as `hand` did, so a past deck's amendment slide is never carried. The slide kind is kept for history, and a past slide still settles on the stage. The cutover (SQLite 102, Postgres 4) withdrew every unanswered or held-over amendment slide on an unheld deck, noted "moved to the Inbox (AFK-687)". The amendments themselves stay pending, so the Inbox lists them.
- **The entry writes rode with it (AFK-865), until AFK-1010.** An amendment also named every auto-mode write its derive would make, accepted with the same Accept, and `close_todo` held the trust todo open until each was in place ([0052](0052-the-users-yes-on-an-ops-policy-card-is-relayed-to-the-classifier-not-described-to-it.md)). That retired on 11 Nov 2026 (below).
- **Consent.** One `OPS_CONSENT_MOVES` on every product: covered, yes; not covered, forward and file nothing, and the Do asks the user `for_user` in the Inbox. A recurring act is trust the readiness check files with `file_trust`, never a policy write waiting on a card. Only a wall is `file_ask`.

## Amended 2026-11-11: the trust half retires (AFK-1010)

Since [ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md) and AFK-1010's first landing (10 Nov 2026) every session runs in bypass, so no classifier reads anything. AFK-1010's second landing retired what this ADR built for it:
- **No projection.** Classifier entries are no longer derived from the policy. `set_auto_mode` and `read_auto_mode` refused every call for one release and are gone, with the `auto_mode_entries` table; the cardless `directWrite`, `OPS_POLICY_TRUST_TASK` (its text kept only in `RETIRED_WAKE_TASKS`), the `next` an accepted policy write returned, and Derive trust are gone.
- **No entry writes.** `file_trust` and `draft_amendment` take no `writes`, and an amendment stores none. A trust todo closes on the user's Accept alone: the Accept's relay tells the ops manager the policy was written and to close the trust todo.
- **Unchanged.** The policy still changes only on the user's card or Inbox Accept, word for word, and `accepted_at` still dates the body that stands.

## Amended 2026-11-13: a rewrite replaces a signed document whole (AFK-6983)

Part of AFK-6950's plan for a shorter Ops policy: todo A, its rewrite route and *The rewrite pane*. An exact edit cannot carry a whole new policy: the card would open on the whole old text in red, and the drafting role would have to send every old character back exactly.

- **A rewrite is an amendment with the whole new text and no old text.** `file_trust` and `draft_amendment` take `rewrite` in place of `old_string` and `new_string`, refused beside either. `draftRewriteOnTrust` stores it with `old_string` empty and `policy_amendments.rewrites_version` naming the accepted version it replaces (`documents.accepted_version`, read by `rewriteVersion`).
- **Which documents take one:** the Ops policy, the Security standard, the Quality register (held to its shape, AFK-3674) and the Balance standard, whose panes draw text. `rewriteRefusal` refuses the Architecture, whose pane draws views, and a Working agreement, whose pane draws terms; the architect's tools don't offer `rewrite` at all.
- **Accept writes it only while that version is still the accepted one** (`rewriteOver`, inside the accept's transaction). It writes the text whole, as an `accept` version naming the person, and records the version it wrote in `policy_amendments.wrote_version`.
- **Any other accepted change settles it at once.** Whatever stamps the document accepted settles every waiting rewrite of it whose version is no longer the accepted one as `refused`, answered by nobody (`settleMovedRewrites`): another amendment's Accept, in its own transaction, and a person's yes to a direct `edit_doc`, `update_doc` or `move_doc` card (`stampAccepted` in `tools/docs.ts`). So no live Accept stands beside a version line that has stopped being true. The drafting role hears it as any refused amendment: at once after an Accept, and from the amendment retry sweep after a card write. Its wake says it was settled unanswered rather than accepted. The refusal at Accept stays as a backstop. From the `hub` delivery that carried AFK-10265's change at 12:12 UTC on 26 Nov 2026, the same writes, and a notice and its Undo, settle every waiting edit on an open trust todo that no longer applies to the text as written (`settleStaleEdits`), the same way.
- **How it reads.** Its subject is *Ops policy, rewrite*, as a first draft's is *…, first draft*; its row reads *Rewrite*, and its push and Audit's line name it the same way. Its pane reads *What it would write*, the version line *In place of version N, the whole of it. Read version N →* (the document's History at that version), the new text, the why, the accept line and the three answers. Settled on the trust todo's page, an accepted rewrite reads *Rewrote the Ops policy as version M, in place of version N* with both versions linked, and any other outcome folds *What it would have written*. Never the red and green diff.

## Amended 2026-12-10: since the `hub` delivery that carried AFK-13648's change at 11:57 UTC on 11 Dec 2026, a change that only narrows is written as a notice

Laurence decided on 10 Dec 2026 that an Ops policy change that only narrows goes as a Security standard narrowing has since AFK-7227. The policy's opening carries the exception, on the terms trust AFK-13660 set. Since the `hub` delivery that carried AFK-13648's change at 11:57 UTC on 11 Dec 2026:
- **The ops manager's `file_trust` takes `narrowing: true`,** as one old_string → new_string edit, on a product afk manages; a Working agreement takes none. `for` is required only without the mark, since a narrowing written as a notice holds no work. The rest of the call goes through `fileNarrowedEdit` in `tools/signed-amendments.ts`, which the Security lead's `file_trust` shares.
- **Code holds what is never a narrowing of the policy** (`heldNotNarrowing` with `ops_manager` in `narrowing.ts`): any edit whose old text starts before the first heading, the policy's opening, which takes in the paragraph keeping the Ops reference beneath the policy; any added, dropped or changed line of the `ops-schedule` block but a `soak:` line, and any soak edit after which the block reads an error the old one didn't or loses a soak (`scheduleHeld`); and any text taken out under *Production*, *Always the user's own hand* or *Money*, or out of a line that names one of them. The shared condition and refusal guards hold too.
- **Otherwise afk's judge decides,** one call with `OPS_NARROWING_RUBRIC`, which reads the whole policy and the old and new lines, never the filer's words, and fails closed. Found narrowing, the edit is written as a `notice` version, its trust todo closes done, and History shows an *Ops policy narrowed* notice from the ops manager with Undo, as `notices.ts` does for the Security standard. Anything else is an ordinary amendment, and `file_trust`'s answer says why.
- **Undo** writes the old lines back as an `undo` version, and `tellOpsOfAmendments` hands the ops manager the person's reason as an undone line (`opsAnsweredLine`), never as an Accept to close.
- **Unchanged.** A widening, a new target, anything that licenses an act, and any change to the exception still change the policy only on the user's Accept, word for word.

## Why

AFK-426 found that the Mandate stood on a sentence the role wrote about itself ("Accepted by the user on …") while it held cardless `set_auto_mode`. So the one gate on cardless trust was prose the gated party could edit. A session on a client's product, refused by the write gate, had nowhere to take what it needed, so the request reached the user outside the document. Making the card the only way in puts the user's yes in the record and lets the stamp gate what code reads from the policy. (Until AFK-1010 it also gated classifier entries projected from it.)

## Retired wake texts

`PLATFORM_WAKE_TASKS` matches a wake's task exactly, so the two Mandate-era texts (the old trust task and alert task) stay registered as `RETIRED_WAKE_TASKS`. Without them, past Derive trust and alert sessions would show their task as though someone had typed it.

## Considered and declined

- **A per-acceptance history table.** Every policy write was already one `document_edits` row with its session and time, so a table would have held the same thing twice. That row held who and when, never what, so AFK-1969 gave every document versions instead, which carry the text each acceptance accepted.
- **Parking only body changes.** A rename off the title, a move or a delete removes what the cardless trust stands on as surely as an edit does. Leaving them open would give an unwatched way out of the gate.
- **Rewriting the two bodies in the migration.** A migration should not rewrite prose the user accepted word for word.
