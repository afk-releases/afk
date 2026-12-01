import { z } from "zod";
import type { Product } from "../domain/products";
import { getTodo, listProducts } from "../store/bound/products";
import { decideRouteFlag, openRouteFlags, routeInstalls, routeReadingsBetween } from "../store/bound/route-readings";
import { checkWindow, heldReader } from "../route-holds";
import { afkOf, runningVersion } from "../route-timings";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The decision that an open todo on afk's list holds the fix for a standing
 * route row (AFK-7384, part 2b of AFK-7370's plan), as `decide_landing_flag`
 * records one for a landing flag. Route rows are the board's afk runs on,
 * with no product, so the holding todo must be on afk's own product
 * (`afkOf`), whatever the deciding seat's product is (Security standard,
 * *The fence*: scopes read from the store). Served where
 * `read_route_readings` is.
 */
export function routeDecisionTools(sessionId: string, afk: () => Promise<Product | null> = async () => afkOf(await listProducts("active")), now: () => Date = () => new Date()): HarnessTool[] {
  return [
    defTool(
      "decide_route_flag",
      "Record that an open todo on afk's list holds the fix for one of the route check's standing rows, as read_route_readings lists them under `standing`. While that todo is open, the check stamps each new spell of the row as heard, with no wake, unless the route reads worse by the check's own slower rule than it does now; once the todo closes, either way, a row still standing for the route tells you again. It replaces any decision before it on the same method, route, kind and quality, and carries across installs and restarts. A Q5 row isn't held: failures always tell. read_route_readings shows the decision on each row as `hold`.",
      {
        method: z.string().min(1).describe("The row's method, e.g. GET"),
        route: z.string().min(1).describe("The row's route, as read_route_readings lists it"),
        kind: z.enum(["target", "slower"]).describe("The row's kind"),
        quality: z.enum(["Q1", "Q2"]).describe("The row's register row"),
        todo: z.string().min(1).describe("The open todo on afk's list that holds the fix, by ref"),
      },
      async (args) => {
        const product = await afk();
        if (!product) throw new Error("there is no afk product whose register the routes read against");
        const row = (await openRouteFlags())
          .filter((f) => f.method === args.method && f.route === args.route && f.kind === args.kind && f.quality === args.quality)
          .sort((a, b) => b.seenAt.localeCompare(a.seenAt))[0];
        if (!row) throw new Error(`no ${args.quality} ${args.kind} row stands for ${args.method} ${args.route}: read_route_readings lists the standing rows`);
        const todo = await getTodo(args.todo);
        if (!todo || todo.productId !== product.id) throw new Error(`no todo ${args.todo} on ${product.name}'s list: a route's fix is held by afk's own todo`);
        if (todo.state !== "open") throw new Error(`${todo.ref} is closed: a route is held only by an open todo`);
        const at = now();
        // The route's figures over the window the check judges by, as the check reads them.
        const version = runningVersion();
        const window = await checkWindow({ version, started: () => at.toISOString(), routeInstalls, routeReadingsBetween, now: at });
        const figures = heldReader(window, version).figures(row.method, row.route) ?? { requests: row.reading.requests, errors: row.reading.errors, timed: 0, p50: null, p95: row.reading.p95 };
        const hold = { method: row.method, route: row.route, kind: row.kind, quality: row.quality, todoId: todo.id, reading: row.reading, figures, decidedBy: sessionId, decidedAt: at.toISOString() };
        await decideRouteFlag(hold);
        return JSON.stringify({ decided: { method: hold.method, route: hold.route, kind: hold.kind, quality: hold.quality, todo: todo.ref, reading: hold.reading, figures, decidedAt: hold.decidedAt } });
      },
    ),
  ];
}
