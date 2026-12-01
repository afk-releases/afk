/*
 * A click op's driver left idle with its run live (AFK-11406). A driver
 * takes no messages, so once a turn ends with its run still live and
 * nothing of its own left running, nothing would start another turn. afk
 * signs it out and ends it `DRIVER_IDLE_MS` after such a turn
 * (`session-turn-ends.ts`, `endIdleDriver` in `click-op-end.ts`), and its
 * run reads lost, saying why.
 */

/**
 * How long a driver sits idle after a turn, its run still live, before afk
 * signs out and ends it (AFK-11406). A driver takes no messages, so once its
 * turn ends nothing would start another: its browser stayed signed in as the
 * approver, the click op read as under way and its pod stayed up, until a
 * person pressed Stop. Five minutes is the grace a Verify gets in the same
 * state (`VERIFY_IDLE_MS`), under the finish hold's ten, so the sign-out
 * comes before it, and inside the hour the Security lead set for a sign-in
 * outliving a driver's last turn (AFK-11411).
 */
export const DRIVER_IDLE_MS = 5 * 60_000;

/**
 * The longest a person holding an idle driver's screen keeps it, from its
 * last turn: the Security lead's hour (AFK-11411). A control whose
 * holder never hands it back, their page closed, starts no turn by itself.
 */
export const DRIVER_HELD_MS = 60 * 60_000;

/** The `session_ended` afk writes as it ends an idle driver (AFK-11406): afk's, not a person's End. */
export const DRIVER_IDLE_END = { by: "afk", driverIdle: true } as const;

/** The `session_ended` afk writes as it ends a driver any other way of its own: nobody signed in, the wrong account, the withhold refused, a refused press. */
export const DRIVER_AFK_END = { by: "afk" } as const;

/** Why an idle driver's run reads lost, as its band shows the approver. */
export const DRIVER_IDLE_WHY = `it sat idle ${DRIVER_IDLE_MS / 60_000} minutes after its last turn, so afk closed it`;
