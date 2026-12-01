import { z } from "zod";
import { decideLandingFlag } from "../store/bound/landing-flags";
import { getTodo } from "../store/bound/products";
import { LANDING_FILE_ACTIONS, type LandingDecision } from "../domain/delivery-chains";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/** A day as the decision keeps it. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The tech lead's decision on a check-time landing flag (AFK-3329, P5 of
 * AFK-3284's plan): for each file dominating the flagged check, what it will
 * do and the todo that does it, or nothing with its reason and the date by
 * which the figure will be back within. Its own product's flags only: the
 * product is the seat's, never an argument, so another product's flag is
 * never matched (Security standard, scoping). It records; it changes nothing
 * a landing or a gate reads.
 */
export function landingDecisionTools(productId: string, sessionId: string, now: () => Date = () => new Date()): HarnessTool[] {
  return [
    defTool(
      "decide_landing_flag",
      "Record your decision on one of your product's standing landing-speed flags on a check's time, following the landing-speed reading: for each file dominating the check, named from a split of its time by cause (what it sends its edges, its fixtures, the processes it starts, the modules it loads): push_down where the seam behind it (the interface through which the tests reach their edge) hasn't changed for four weeks; where it still moves, cheaper_fixtures, cheaper_edge (its edge made cheaper to reach while it stays real), narrow_loads (narrowing what it loads) or capacity; each with the todo on your product's list that does the work, or none with that file's reason. Where any file is none, give back_by, the day by which the check's figure will be back within what the flag is judged against, after today. It replaces any decision before it on that flag, and goes once the flag clears and comes back as a new finding. A re-tell of the flag shows the decision and whether back_by has passed. It records only: it changes no check, gate or landing. `read_landing_speed` shows it on the flag.",
      {
        repo: z.string().min(1).describe("The flag's repo, as read_landing_speed lists it"),
        check: z.string().min(1).describe("The flagged check's name, e.g. suite"),
        basis: z.enum(["week_before", "four_weeks", "target"]).describe("What the flag is judged against, as read_landing_speed lists it"),
        files: z
          .array(
            z.object({
              path: z.string().min(1).max(500).describe("The test file, as the reading or read_landing_speed gives it; for a check whose command runs no test runner, such as a typecheck, which is timed whole, its command, as its one file"),
              action: z.enum(LANDING_FILE_ACTIONS).describe("push_down, cheaper_fixtures, cheaper_edge, narrow_loads, capacity, or none"),
              todo: z.string().min(1).optional().describe("The todo on your product's list that does the work, by ref; required for every action but none"),
              reason: z.string().min(1).max(1000).optional().describe("Why nothing is done to this file; required for none"),
            }),
          )
          .min(1)
          .max(20)
          .describe("A decision for each file dominating the check"),
        back_by: z.string().regex(DAY).optional().describe("YYYY-MM-DD: the day by which the figure will be back within; required where any file is none, and after today"),
      },
      async (args) => {
        const product = await requireProduct(productId);
        const paths = new Set<string>();
        const files: LandingDecision["files"] = [];
        for (const f of args.files) {
          if (paths.has(f.path)) throw new Error(`${f.path} is decided twice`);
          paths.add(f.path);
          if (f.action === "none") {
            if (!f.reason) throw new Error(`${f.path}: a file left as it is needs a reason`);
            if (f.todo) throw new Error(`${f.path}: a file left as it is takes no todo`);
            files.push({ path: f.path, action: f.action, todo: null, reason: f.reason });
            continue;
          }
          if (!f.todo) throw new Error(`${f.path}: ${f.action} needs the todo on ${product.name}'s list that does the work`);
          const todo = await getTodo(f.todo);
          if (!todo || todo.productId !== productId) throw new Error(`no todo ${f.todo} on ${product.name}'s list`);
          files.push({ path: f.path, action: f.action, todo: todo.ref ?? f.todo, reason: f.reason ?? null });
        }
        const today = now().toISOString().slice(0, 10);
        if (files.some((f) => f.action === "none") && !args.back_by) throw new Error("a file left as it is needs back_by: the day by which the figure will be back within");
        if (args.back_by !== undefined) {
          const day = new Date(`${args.back_by}T00:00:00Z`);
          if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== args.back_by) throw new Error(`${args.back_by} is no day`);
          if (args.back_by <= today) throw new Error(`back_by ${args.back_by} is not after today, ${today}`);
        }
        const decision: LandingDecision = { files, backBy: args.back_by ?? null, decidedBy: sessionId, decidedAt: now().toISOString() };
        const flag = await decideLandingFlag({ productId, repo: args.repo, check: args.check, basis: args.basis }, decision);
        if (!flag) throw new Error(`${product.name} has no standing flag on ${args.repo}'s ${args.check} check's time against ${args.basis}: read_landing_speed lists the flags`);
        return JSON.stringify({ decided: { repo: flag.repo, check: flag.check, basis: flag.basis, decision: flag.decision } });
      },
    ),
  ];
}
