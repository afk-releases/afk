<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0103 A signed document's first draft is an amendment that creates it" (6334f75a-1dd8-47e6-b523-a6fd186faa56); change it there. -->

# 0103 A signed document's first draft is an amendment that creates it

**Status:** accepted, 29 Oct 2026 (AFK-3547, P1 of AFK-3531's plan, on Laurence Hartgill's word).

## Context

A signed document — the Ops policy, the Security standard, the Balance standard, the Quality register, the Architecture, and an unmanaged product's Working agreement (AFK-2654) — changes only when a person accepts it. Since AFK-687 a change made while the user is away is an amendment: an exact edit on a trust todo, answered in the Inbox. A create had no text to amend, so `policyCardRefusal` let it through to a permission card held by the role's live session. On 29 Oct six first drafts waited that way, each keeping its session running, and the architect's first drawing reached the Inbox as "Waiting on a permission" with Yes, No and "Tell Claude what to do instead". Nothing but the held session stopped a second draft of the same document.

## Decision

A first draft is an amendment that creates its document (`policy_amendments.creates`): its old text empty and its new text the whole draft, on a trust todo of its own.

- `create_doc` of a signed document never writes it, whoever is in the role's conversation. It files the first draft (`fileFirstDraft`), titled by its `headline`, with its `why` as the trust todo's body, and returns the ref. Nothing holds the session.
- While a first draft of a document is on an open trust todo, answered or not, `create_doc` of it returns `written: false` naming it, as a result rather than an error. The role's drafting wakes don't fire: the architect's kick-off and the Delivery lead's draft task.
- It is answered as a change is: through the same `amendment:<id>` Policy approvers' gate and route, which is a person's press alone. Its Accept inserts the document, or fills an unaccepted one of its role, and stamps it accepted with who accepted it, in the transaction that settles it (`acceptAmendment`). Its Accept is refused, writing nothing, where the document was accepted meanwhile.
- Change it… and Decline… tell the role the words. It redraws with `draft_amendment`'s `content` on the same trust todo, superseding the draft it carried. The ops manager's carries its auto-mode writes beside it.
- The Inbox item reads "<Document>, first draft". A text first draft is reviewed whole in its pane. An Architecture's pane shows its views small and links the Architect page, where it is reviewed full size.

## Consequences

- One store shape serves both kinds of amendment, so History, Audit, the push and telling the role need no second route; each reader tells a create from a change by `creates`.
- A first-draft card waiting when a server carrying this restarts comes over without anybody answering it: the session's runner sends the waiting `create_doc` again (`runner-channel.ts`), and the new server files the item, or names the one that waits.
- No signed document is written by a session's word in any conversation. A change while the user is in the role's conversation still parks on their card.
