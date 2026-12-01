# CONTEXT Document Format

The glossary is a platform document titled `CONTEXT`, at the altitude of its natural scope: a product's language on that product, language spanning a client's products on the client.

## Structure

```md
# {Context Name}

{One or two sentence description of what this context is and why it exists.}

## Language

**Order**:
{A one or two sentence description of the term}
_Avoid_: Purchase, transaction

**Invoice**:
A request for payment sent to a customer after delivery.
_Avoid_: Bill, payment request

**Customer**:
A person or organization that places orders.
_Avoid_: Client, buyer, account
```

## Rules

- **Be opinionated.** When multiple words exist for the same concept, pick the best one and list the others under `_Avoid_`.
- **Keep definitions tight.** One or two sentences max. Define what it IS, not what it does.
- **Only include terms specific to this project's context.** General programming concepts (timeouts, error types, utility patterns) stay out even if the project uses them extensively. Before adding a term, ask: is this a concept unique to this context, or a general programming concept? Only the former goes in.
- **Group terms under subheadings** when natural clusters emerge. If all terms belong to a single cohesive area, a flat list is fine.

## Single vs multiple contexts

**Single context (most products):** One `CONTEXT` document on the product.

**Multiple contexts:** Each context gets its own `CONTEXT` document (one per product, or in per-context folders within a product), and a `CONTEXT-MAP` document at the owning altitude lists the contexts and how they relate:

```md
# Context Map

## Contexts

- [Ordering](doc:<ordering_context_doc_id>) — receives and tracks customer orders
- [Billing](doc:<billing_context_doc_id>) — generates invoices and processes payments
- [Fulfillment](doc:<fulfillment_context_doc_id>) — manages warehouse picking and shipping

## Relationships

- **Ordering → Fulfillment**: Ordering emits `OrderPlaced` events; Fulfillment consumes them to start picking
- **Fulfillment → Billing**: Fulfillment emits `ShipmentDispatched` events; Billing consumes them to generate invoices
- **Ordering ↔ Billing**: Shared types for `CustomerId` and `Money`
```

The skill infers which structure applies:

- If a `CONTEXT-MAP` document exists, read it to find contexts
- If only a single `CONTEXT` document exists, single context
- If neither exists, create a `CONTEXT` document lazily when the first term is resolved

When multiple contexts exist, infer which one the current topic relates to. If unclear, ask.
