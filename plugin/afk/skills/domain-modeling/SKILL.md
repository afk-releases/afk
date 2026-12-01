---
name: domain-modeling
description: Build and sharpen a project's domain model. Use when terminology or a ubiquitous language needs pinning down, an architectural decision needs recording, or another skill needs the model maintained.
---

# Domain Modeling

Actively build and sharpen the project's domain model as you design. This is the *active* discipline — challenging terms, inventing edge-case scenarios, and writing the glossary and decisions down the moment they crystallise. (Merely *reading* the glossary for vocabulary is not this skill — that's a one-line habit any skill can do. This skill is for when you're changing the model, not just consuming it.)

(Vendored from mattpocock's skill of the same name — MIT, LICENSE sits in this directory — and adapted to write through the session's doc tools.)

## Where the model goes

Write the glossary and ADRs with this session's doc tools (`create_doc` for a new one, `edit_doc` to add to one already written), at the altitude of their natural scope:

- **The glossary** is a single document titled `CONTEXT`. A product's language goes on that product; language spanning a client's products goes on the client. Use the format in [CONTEXT-FORMAT.md](./CONTEXT-FORMAT.md).
- **ADRs** are documents in the `adr` folder (slash-separated folder paths), named with sequential numbering: `0001 {short title}`, `0002 {short title}`, etc. List the folder's docs to find the highest existing number. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).

Create documents lazily — only when you have something to write. If no `CONTEXT` document exists, create one when the first term is resolved. If this session has no doc tools in scope for the right altitude, say where the document should go and leave it there.

## During the session

### Challenge against the glossary

When the user uses a term that conflicts with the existing language in the `CONTEXT` document, call it out immediately. "Your glossary defines 'cancellation' as X, but you seem to mean Y — which is it?"

### Sharpen fuzzy language

When the user uses vague or overloaded terms, propose a precise canonical term. "You're saying 'account' — do you mean the Customer or the User? Those are different things."

### Discuss concrete scenarios

When domain relationships are being discussed, stress-test them with specific scenarios. Invent scenarios that probe edge cases and force the user to be precise about the boundaries between concepts.

### Cross-reference with code

When the user states how something works, check whether the code agrees. If you find a contradiction, surface it: "Your code cancels entire Orders, but you just said partial cancellation is possible — which is right?"

### Update the glossary inline

When a term is resolved, update the `CONTEXT` document right there. Capture terms as they happen rather than batching them up. Use the format in [CONTEXT-FORMAT.md](./CONTEXT-FORMAT.md).

The glossary is totally devoid of implementation details. It is a glossary and nothing else.

### Offer ADRs sparingly

Only offer to create an ADR when all three are true:

1. **Hard to reverse** — the cost of changing your mind later is meaningful
2. **Surprising without context** — a future reader will wonder "why did they do it this way?"
3. **The result of a real trade-off** — there were genuine alternatives and you picked one for specific reasons

If any of the three is missing, skip the ADR. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).
