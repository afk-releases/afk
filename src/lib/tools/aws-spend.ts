import { z } from "zod";
import { getProduct } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { isPlatformProduct } from "../history/reach";
import { readBudget, readMonth, readScope } from "../aws-reader";
import { defTool, type HarnessTool } from "../harness-tool";

/** Whether `productId` is afk's own product. */
async function onAfk(productId: string): Promise<boolean> {
  const product = await getProduct(productId);
  return !!product && isPlatformProduct(product);
}

/** Whether `session` is the ops manager of `productId`. */
function opsManagerOf(session: { job: string | null; altitude: string; attachId: string }, productId: string): boolean {
  const seat = session.job === "ops_manager" && session.altitude === "product";
  return seat && session.attachId === productId;
}

/** Refuse every session but afk's own ops manager, on afk's own product. */
async function refuseAllButOpsManager(opts: { productId: string; sessionId: string }): Promise<void> {
  const session = await getSession(opts.sessionId);
  if (!session) throw new Error("this session is not known to afk");
  const allowed = opsManagerOf(session, opts.productId) && (await onAfk(opts.productId));
  if (!allowed) throw new Error("only afk's ops manager reads AWS's spend as its reader");
}

/**
 * `aws_spend` (AFK-10846): afk's ops manager reads the AWS rehearsal's spend
 * through the hub, as AWS's reader (`aws-reader.ts`). It refuses every other
 * job and product.
 */
export function awsSpendTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "aws_spend",
      "Read the AWS rehearsal's spend (AFK-10846), as AWS's reader, a role in the organisation's management account that may only view the one budget and read Cost Explorer's costs through a billing view of the rehearsal's accounts, never a write, a key or a Secret. Only afk's ops manager may call it. The hub assumes the role on a token from the cluster it runs in, makes the read and answers with the figures alone, so you hold no credential. `read: \"budget\"` answers the budget's limit, its actual spend this month and its forecast, as Budgets last worked them out (up to three times a day). `read: \"scope\"` proves the role's scope: it makes one Cost Explorer call for this month without the billing view, which IAM should refuse, and answers only `held` (true on IAM's AccessDeniedException, false where Cost Explorer answered, null where neither reads) and the code, never a figure. `read: \"month\"` answers a month's cost in the rehearsal's accounts by service and account, tax among the services, the largest first, with the total and whether AWS still marks it estimated: this month unless `month` names another, as YYYY-MM. Each page of a month's read is a Cost Explorer request at $0.01, and the reader refuses past 100 such requests in a calendar month, the Ops policy's cap; a budget's read costs nothing. afk records each request AWS is sent, naming your session.",
      {
        read: z.enum(["budget", "month", "scope"]).describe("budget: the budget's limit, actual and forecast; month: one month's cost by service and account; scope: whether IAM refuses a Cost Explorer call outside the billing view"),
        month: z.string().optional().describe("The month a month's read covers, as YYYY-MM; this month where none is named"),
      },
      async function awsSpend({ read, month }) {
        await refuseAllButOpsManager(opts);
        if (read === "month") return JSON.stringify(await readMonth(opts, month));
        if (month) throw new Error(`a ${read} read takes no month: it reads this month's own period`);
        if (read === "scope") return JSON.stringify(await readScope(opts));
        return JSON.stringify(await readBudget(opts));
      },
    ),
  ];
}
