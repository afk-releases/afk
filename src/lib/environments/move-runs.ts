/** The steps of an installation's move between a Do's two full copies (AFK-10068), as `pinned_copy` takes them: copy-moves.ts runs them. */
export const MOVE_RUNS = ["keys", "export", "import", "nightly", "rejoin"] as const;
export type MoveRun = (typeof MOVE_RUNS)[number];

/** How an import's archive is spoiled, so the holder sees import.sh refuse it. */
export const SPOILS = ["tampered", "foreign"] as const;
export type Spoil = (typeof SPOILS)[number];
