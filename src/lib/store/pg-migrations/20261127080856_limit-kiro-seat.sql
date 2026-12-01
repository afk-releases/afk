-- AFK-10905. A Kiro credits reading keeps what Kiro's GetUsageLimits said
-- of the seat beside its credits used and allowance: its plan, overage,
-- pooling, and the trial, bonus and add-on grants, as a `KiroSeatFacts`
-- object (`src/lib/domain/kiro-seat.ts`). NULL on every other window, on a
-- reading that named none of it, and on every row stored before.
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE limit_readings ADD COLUMN kiro_seat jsonb;
