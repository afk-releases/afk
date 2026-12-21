/**
 * A `journeys-replayed` label whose first line is a replay lost once and
 * running again (AFK-6522), with when: `utcWords`' whole moment (AFK-12231),
 * or the bare "13:00 UTC" a line stored before it names.
 */
export const LOST_ONCE = /^journeys replayed: \S+'s replay on .+? was lost, and runs again at ((?:\d{4}-\d\d-\d\d )?\d\d:\d\d UTC)/;
