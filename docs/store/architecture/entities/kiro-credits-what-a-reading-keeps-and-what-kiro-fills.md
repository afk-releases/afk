<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Kiro credits: what a reading keeps and what Kiro fills" (94dcceb5-152e-4df9-a79b-c08b7b34590a); change it there. -->

# Kiro credits: what a reading keeps and what Kiro fills

## What a credits reading keeps

Every `monthly_credits` reading of a Kiro seat keeps its used figure, its allowance and its reset, as [Limit readings, and the share rule that prices the ledger against them](the-spend-ledger-and-limit-readings/limit-readings-and-the-share-rule-that-prices-the-ledger-against-them.md) sets out. Since AFK-10905 it also keeps what the seat's `GetUsageLimits` answer says of its plan, overage and grants:

- **`KiroSeatFacts`** in `src/lib/domain/kiro-seat.ts`, read by `seatOf` in `kiroUsageOf` (`src/lib/kiro-management.ts`), under Kiro's own field names:
  - `subscription`: `subscriptionInfo`'s `type`, `subscriptionTitle`, `overageCapability` and `upgradeCapability`;
  - `overageStatus`: `overageConfiguration.overageStatus`;
  - from the credit entry: `currentOverages`, `overageRate`, `overageCharges`, `overageCap` (the two figures with their `WithPrecision` twins), `currency` and `dimensionType`;
  - `freeTrial` (`freeTrialInfo`), `bonuses` and `addOns` (`overageCredits`), each grant with its used figure, its size and its expiry.
- **A field Kiro leaves out is absent,** never a zero or a plan. A field Kiro gives as null, and a list it gives empty, read the same as one it leaves out, so a stored reading can't tell those three apart. `userInfo`, which names the person, is never read.
- **`limit_readings.kiro_seat`**, a jsonb column, keeps them on each reading. `SAME_AS_NEWEST` compares it, so a change of plan, overage or pack is stored even where the used figure and allowance didn't move.
- **`limits[].week.seat` on `/api/status`** carries the newest reading's facts while the seat's month runs, beside the window's `readAt`. Settings › Model accounts words them under the seat's credits (`kiroSeatLine` in `kiro-seat-words.ts`).

## How a credit is priced

The facts a reading keeps price nothing. Each Kiro account holds one price per credit, `creditPrice`, set in the dialog for the account and defaulting to `KIRO_CREDIT_PRICE` (0.04) in `src/lib/domain/clients.ts`. afk books every credit the seat spends at that price. 0.04 is Kiro's rate for the credits in a credit pool, for add-on packs and for overage. Kiro's individual plans, Pro to Power, work out at $0.02 an included credit, so a seat on one of those books at 0.04 unless a person sets 0.02 on the account. Laurence chose on 29 Nov 2026 (AFK-10870) not to price credits by kind, since Dev Squad's only seat is a credit pool.

## What Kiro fills for a real seat on a sign-in

**Read on 28 Nov 2026 (AFK-10906)** for *Staging Kiro*, staging's only Kiro account, a seat on an Identity Center sign-in. It comes from the newest stored credits reading, taken at 21:29:38 UTC, read from staging's `/api/status` while staging ran afk 3769693. Reading it ran no session on the seat and spent no credits.

| Field | What Kiro gave |
|---|---|
| `subscriptionInfo.type` | `CREDIT_POOL` |
| `subscriptionInfo.subscriptionTitle` | `KIRO CREDIT POOLING` |
| `subscriptionInfo.overageCapability` | `OVERAGE_INCAPABLE` |
| `subscriptionInfo.upgradeCapability` | `UPGRADE_INCAPABLE` |
| `overageConfiguration.overageStatus` | `DISABLED` |
| `currency` | `USD` |
| `dimensionType` | `NON_POOLED` |
| `currentOverages`, `currentOveragesWithPrecision` | 0 |
| `overageCharges` | 0 |
| `overageRate`, `overageCap`, `overageCapWithPrecision` | left out, or null |
| `freeTrialInfo` | left out, null or empty of figures |
| `bonuses` | left out, or an empty list |
| `overageCredits` (add-on packs) | left out, or an empty list |

The month's credits used stood at 12.998% of the allowance, about 130 of its 1,000.

What the read settles:
- **The plan.** Kiro names a credit-pooling subscription, which none of the five individual types (KIRO_FREE, KIRO_PRO, KIRO_PRO_PLUS, KIRO_PRO_MAX, KIRO_POWER) covers. `dimensionType` says NON_POOLED all the same, so a seat's pooling can't be read from `dimensionType` alone: a seat on a credit pool can carry `type` CREDIT_POOL with a NON_POOLED credit entry.
- **Overage.** It is off and can't be turned on, and Kiro gives no overage rate or cap for the seat.
- **Trial, bonus and add-on credits.** The seat holds none, so the read can't say whether `currentUsage` counts them beside plan credits. Until a seat that holds them is read, Kiro's documented order stands: plan credits first, then trial and bonus credits, then add-on packs, then overage.
