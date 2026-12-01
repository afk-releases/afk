/**
 * The terminal drawer's shells, as GET /api/terminal lists them: declared
 * below `TerminalDrawer.tsx`, so the components it renders name them without
 * reaching back up to it (AFK-5216).
 */

export interface Shell {
  id: string;
  label: string;
  note: string | null;
  cwd: string;
  createdAt: string;
  exited: { code: number; signal: number; at: string } | null;
  viewers: number;
  /** The parked command card this shell was opened for, if any (AFK-276). */
  requestId: string | null;
  /** A command a session placed here that has not been run — `PlacedBanner`. */
  placed: { by: string | null } | null;
  /**
   * A placement still on its way to the prompt (AFK-288). It withholds the
   * card's Done, and the strip above the terminal says so (AFK-298).
   */
  placing: boolean;
  /**
   * The card's place this terminal opened at (`terminal-place.ts`), and
   * whether its prompt is empty and the shell's own, so a command card may
   * place into it (AFK-6420). A pod's agent from before that says neither,
   * and its terminals are never a card's.
   */
  at?: string | null;
  free?: boolean;
  /** Every card placed into it, by request id. */
  placedFor?: string[];
  /**
   * Client-side only: the server no longer has this shell, and the tab is
   * being kept anyway so that what you were reading does not vanish without a
   * word. `restart` where the connection failed first — afk went down and
   * took its shells with it — and `elsewhere` where it did not, which means
   * another browser closed this tab. `idle` on a hub, where the person's
   * shell pod ended after an hour with no byte in or out (AFK-1124).
   */
  ended?: "restart" | "elsewhere" | "idle";
  /**
   * Client-side only: a shell asked for and not yet given (AFK-1603). Its tab
   * opens the moment + is pressed, so what is said about it while it starts,
   * or why it was refused, is said in its own tab rather than above whichever
   * tab was open. `session` where it is going to a session's pod, whose
   * starting is not the person's own terminal's.
   */
  opening?: {
    refused: string | null;
    session: boolean;
    /**
     * On a hub, the open this tab follows in the list (AFK-4624): the POST
     * answers at once, and the list says the step it is at, its shell once it
     * opens, or why it failed. `startedAt` is the server's for this press, so
     * an earlier press of the same id is never read for this one.
     */
    follow?: { id: string; startedAt: string } | null;
    step?: OpenStep | null;
    /** When the list last showed this open waiting for room (AFK-8997): the four minutes count from here. */
    roomAt?: number | null;
  };
}

/** Where an open on a hub is (`shells.ts`): making the pod, waiting for room for it, bringing a repo up to main, or opening the shell. */
export type OpenStep = { kind: "pod" } | { kind: "room" } | { kind: "repo"; repo: string } | { kind: "shell" };
