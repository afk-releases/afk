/**
 * A kind of record kept in flight across a restart, as each module that keeps
 * one declares it: below `takeover.ts`, which loads every such module, so
 * they name the type without reaching above themselves (AFK-5216).
 */
export interface InFlightKind {
  /** Unique; the boot log says it. */
  name: string;
  /** Which server keeps this kind in flight: the dev server, a hub's leader, or either. */
  on: "dev" | "hub" | "both";
  /** Take over what a previous lifetime left: how many records were taken up again, and how many marked interrupted. */
  takeOver(): Promise<{ resumed: number; lost: number }>;
}
