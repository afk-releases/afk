/** The steps of an installation's move between a Do's two full copies (AFK-10068), as `pinned_copy` takes them: copy-moves.ts runs them. */
export const MOVE_RUNS = ["keys", "export", "import", "nightly", "rejoin"] as const;
export type MoveRun = (typeof MOVE_RUNS)[number];

/** Each run afk makes on a Do's full copy: a move's steps, and a delivery of a second commit into the copy (AFK-13415), which `pinned_copy` asks for as `deliver`. */
export type CopyRun = MoveRun | "deliver";

/** How an import's archive is spoiled, so the holder sees import.sh refuse it. */
export const SPOILS = ["tampered", "foreign"] as const;
export type Spoil = (typeof SPOILS)[number];
