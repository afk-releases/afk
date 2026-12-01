<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The spend ledger and limit readings" (d935a1f6-7ee6-47c6-8514-386bc42d609c); change it there. -->

# The spend ledger and limit readings

### The spend ledger and limit readings

`spend` is one row per thing that cost money (AFK-315), and `limit_readings` is a fact about a Claude account (AFK-316) that prices it. What this document held is in three parts in `architecture/entities/the-spend-ledger-and-limit-readings`, each read whole in one `read_doc`, split along its two sections, the second in two at *The meter guard*, on 29 Nov 2026 (AFK-11169):

- [The spend ledger: a delta row per cost, its todos and its checks](the-spend-ledger-and-limit-readings/the-spend-ledger-a-delta-row-per-cost-its-todos-and-its-checks.md): a row holds a delta, how a row reaches its todos (stamps, shares and one seam), kind and job, the log as the record, the gateway's meter that checks a pod's report, a Kiro seat's ledger against Kiro's own count, and the turn of the month.
- [Limit readings, and the share rule that prices the ledger against them](the-spend-ledger-and-limit-readings/limit-readings-and-the-share-rule-that-prices-the-ledger-against-them.md): a reading per account and window, when each was last read, the gateway's readings in a cell, keeping pooled subscriptions fresh, the share rule and the rate book, and the panes, Spend, `read_spend` and the status bar that read them.
- [The meter guard, resets in hand, money waits and the pace's spend](the-spend-ledger-and-limit-readings/the-meter-guard-resets-in-hand-money-waits-and-the-paces-spend.md): the meter guard that holds new starts for a pool's room, Claude resets in hand, tier-1 upkeep past it, scheduled manager work waiting for money, and the pace's read of a product's spend.
