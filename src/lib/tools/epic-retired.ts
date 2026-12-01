import { z } from "zod";

/* AFK-1315 (ADR 0089) retired the epic as an owner, as AFK-206 had the
   session: an epic is a deliverable and the label it is ordered by, and the
   plans and designs drawn for it stay with the exploration that drew them,
   so a later exploration adding to an epic writes its own plan rather than
   working inside another's. `epic_id` stays declared on every doc and design
   tool, only to refuse it, for the reason `session_id` did: a zod schema
   strips a field it does not know, and a session still told to name one
   would land its plan silently in the canonical tree. */
export const EPIC_RETIRED =
  "epic_id is refused: an epic has no documents or designs. A plan or a design stays with the exploration that drew it — an exploration keeps it as a draft (draft: true) and turns it into its plan with make_plan, and read_todo lists the plans of a todo's filer under filedBy and an epic's under drawnBy. Attach what one pass settled about one todo with todo_id instead";

/**
 * `epic_id`, declared on every doc and design tool only to be refused
 * (AFK-1315) — see EPIC_RETIRED. Its own module, since `docs.ts` and
 * `designs.ts` both declare it and the first imports the second.
 */
export const epicRefused = z
  .string()
  .min(1)
  .optional()
  .describe("Refused: an epic has no documents or designs. A plan stays with the exploration that drew it, which read_todo lists.");
