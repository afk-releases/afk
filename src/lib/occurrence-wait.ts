import { z } from "zod";
import { listAlertGroupStates, listAlertSources } from "./store/bound/alert-poll";
import { listDecisions } from "./store/bound/audit";
import { getDeliveryTarget, listDeliveries } from "./store/bound/deliveries";
import { placeReadingsBetween } from "./store/bound/place-readings";
import { getProduct } from "./store/bound/products";
import { firstRouteLookSince } from "./store/bound/route-readings";
import { ALERT_SOURCE_KINDS } from "./store/alert-poll";
import { JUDGEMENT_STATES, type Occurrence, type OccurrenceWaitSpec, type Todo } from "./domain/todos";
import type { Product } from "./domain/products";
import { JUDGED, MAX_JUDGEMENT_WORDS, ROUTE_METHODS } from "./awaits";
import { placeCarries } from "./place-carries";
import { API_ROUTES, PAGES, routePattern } from "./route-manifest";

/**
 * A wait on an occurrence afk records (AFK-11122): a parked Do's
 * (`wait_for`) or a todo's nobody is on (`update_todo`'s `wait`), met once
 * the occurrence's own record shows one after the wait was written. Each is
 * read from the record that already keeps it, with nothing stored for the
 * wait: a target's probes in `place_readings`, by the hour, an alert group's state, a
 * delivery's judgement, a person's look at a route in `route_readings`, and
 * an export in Audit's decisions. Apart from the sweeps so that the tools
 * can check one against its product before it is written, as
 * `delivery-wait.ts` is for deliveries. What a card calls one is
 * `occurrenceWaitWords`, in `awaits.ts`, which the browser reads.
 */

function short(sha: string): string {
  return sha.slice(0, 7);
}

function at(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

type Of<K extends Occurrence["on"]> = Extract<Occurrence, { on: K }>;

/**
 * A probe that answered, under a version the target received that carries
 * the commit, in an hour begun at or after the wait: probes are kept by the
 * hour, so the hour the wait was written in may hold only probes from
 * before it, and is never read as after, which can lift it up to an hour late.
 */
async function servedAfter(product: Product, o: Of<"serves">, after: string): Promise<string | null> {
  const target = await getDeliveryTarget(product.id, o.target);
  if (!target) return null;
  const from = Date.parse(after);
  const answered = ((await placeReadingsBetween(product.id, o.target, after, new Date(Date.now() + 3_600_000).toISOString())) ?? []).filter(
    (p) => Date.parse(p.hour) >= from && p.version && p.requests > p.errors,
  );
  for (const version of [...new Set(answered.map((p) => p.version))]) {
    if (await placeCarries(product, { by: "target", target }, o.repo, o.commit, version)) return `its probe answered under ${short(version)}, which carries it`;
  }
  return null;
}

/** The first of the source's groups to go bad after the wait. */
async function wentBadAfter(product: Product, o: Of<"alert">, after: string): Promise<string | null> {
  const ids = new Set((await listAlertSources(product.id)).filter((s) => s.kind === o.source && (!o.label || s.label === o.label)).map((s) => s.id));
  if (ids.size === 0) return null;
  const bad = (await listAlertGroupStates(product.id))
    .filter((g) => ids.has(g.sourceId) && g.state === "bad" && g.firstBadAt !== null && Date.parse(g.firstBadAt) >= Date.parse(after))
    .sort((a, b) => Date.parse(a.firstBadAt!) - Date.parse(b.firstBadAt!))[0];
  return bad ? `${bad.label ?? bad.groupKey} went bad at ${at(bad.firstBadAt!)}` : null;
}

/** The first delivery to the target to finish in the state after the wait, its judgement holding the words. */
async function judgedAfter(product: Product, o: Of<"judgement">, after: string): Promise<string | null> {
  const words = o.words?.toLowerCase();
  const judged = (await listDeliveries(product.id, { target: o.target, state: o.state, finishedSince: after, limit: null }))
    .filter((d) => !words || (d.judgement ?? "").toLowerCase().includes(words))
    .sort((a, b) => Date.parse(a.finishedAt ?? a.createdAt) - Date.parse(b.finishedAt ?? b.createdAt))[0];
  return judged ? `the delivery of ${short(judged.version)} ${JUDGED[o.state]} at ${at(judged.finishedAt ?? judged.createdAt)}` : null;
}

/** A person's first look at the route after the wait. */
async function lookedAfter(_product: Product, o: Of<"route">, after: string): Promise<string | null> {
  const look = await firstRouteLookSince(o.route, o.method ?? null, after);
  return look ? `a person looked at it in the hour from ${at(look.hour)}, on afk ${short(look.version)}` : null;
}

/** The first export of the product's record of changes after the wait. */
async function exportedAfter(product: Product, _o: Of<"export">, after: string): Promise<string | null> {
  const [made] = await listDecisions({ productId: product.id, kind: "export", since: after, limit: 1 });
  return made ? `${made.personName} exported at ${at(made.at)}` : null;
}

/** Each kind's read of its own record. */
const AFTER: { [K in Occurrence["on"]]: (product: Product, o: Of<K>, after: string) => Promise<string | null> } = {
  serves: servedAfter,
  alert: wentBadAfter,
  judgement: judgedAfter,
  route: lookedAfter,
  export: exportedAfter,
};

/** What the occurrence's record shows came after `after`, for the line its lift writes, or null while nothing has. */
export async function occurrenceAfter(product: Product, wait: OccurrenceWaitSpec): Promise<string | null> {
  const read = AFTER[wait.occurrence.on] as (product: Product, o: Occurrence, after: string) => Promise<string | null>;
  return await read(product, wait.occurrence, wait.after);
}

/** The await sweep's and the park sweep's read: the todo's product, then its record. */
export async function occurredFor(todo: Todo, wait: OccurrenceWaitSpec): Promise<string | null> {
  const product = await getProduct(todo.productId);
  return product ? await occurrenceAfter(product, wait) : null;
}

async function targetProblem(product: Product, o: Of<"serves"> | Of<"judgement">): Promise<string | null> {
  if (!(await getDeliveryTarget(product.id, o.target))) return `${product.name} has no delivery target ${o.target} — list_deliveries lists its targets`;
  return o.on === "serves" && !product.repos.some((r) => r.name === o.repo) ? `${product.name} has no repo ${o.repo}` : null;
}

async function sourceProblem(product: Product, o: Of<"alert">): Promise<string | null> {
  const sources = (await listAlertSources(product.id)).filter((s) => s.kind === o.source);
  if (sources.length === 0) return `${product.name} has no ${o.source} alert source, so no group of one can go bad`;
  return o.label && !sources.some((s) => s.label === o.label) ? `${product.name}'s ${o.source} sources are ${sources.map((s) => s.label).join(", ")}, not ${o.label}` : null;
}

/**
 * A route afk's running manifest holds (AFK-11802), as its route readings
 * name it: a key of `API_ROUTES` or `PAGES`, so a release that drops the
 * route leaves a wait on it one nothing can meet. A concrete path one of the
 * manifest's patterns matches is refused naming that pattern.
 */
async function routeProblem(_product: Product, o: Of<"route">): Promise<string | null> {
  if (Object.hasOwn(API_ROUTES, o.route) || Object.hasOwn(PAGES, o.route)) return null;
  const pattern = routePattern(o.route);
  return pattern
    ? `${o.route} is a path, not a route — name it as afk's route readings do, like ${pattern}`
    : `${o.route} is not one of afk's routes — name it as afk's route readings do, like /api/todos/[id]`;
}

const PROBLEMS: { [K in Occurrence["on"]]: (product: Product, o: Of<K>) => Promise<string | null> } = {
  serves: targetProblem,
  judgement: targetProblem,
  alert: sourceProblem,
  route: routeProblem,
  // The product's record of changes is there for every product.
  export: async () => null,
};

/**
 * Why an occurrence can't be waited on in this product, or null where it
 * can: a target, a repo or an alert source the product has, or a route
 * afk's manifest holds, so the wait is one its record can meet.
 */
export async function occurrenceProblem(product: Product, o: Occurrence): Promise<string | null> {
  return await (PROBLEMS[o.on] as (product: Product, o: Occurrence) => Promise<string | null>)(product, o);
}

/**
 * Why an occurrence wait still unmet can never be met (AFK-11802, rule
 * 2.9), or null where it still may: what it names, a target, a repo, an
 * alert source or a route of afk's, has gone since it was written, read by
 * the test the tools refuse one by before it is written
 * (`occurrenceProblem`). The park sweep revives a Do with it, as it does on
 * a delivery wait whose target is gone (AFK-1924), and the await sweep
 * marks a Backlog wait with it, as it does an install's (AFK-11130). An
 * export's record of changes never goes, and a product gone leaves the
 * wait as it is.
 */
export async function occurrenceGoneFor(todo: Pick<Todo, "productId">, wait: OccurrenceWaitSpec): Promise<string | null> {
  const product = await getProduct(todo.productId);
  return product ? await occurrenceProblem(product, wait.occurrence) : null;
}

/**
 * What `update_todo`'s and `add_todo`'s `wait` says of the five (AFK-11802):
 * each field in backticks beside what it waits on, which a test holds to
 * `OCCURRENCE_INPUTS` both ways.
 */
export const OCCURRENCE_WAIT_HINT =
  "an occurrence afk records (a target serving a commit, `serves`; an alert going bad, `alert`; a delivery judged, `judgement`; a look at a route, `route`; an export, `export`) is `occurrence`";

/** `wait_for`'s clause for its `occurrence` (AFK-11122), naming the five as `OCCURRENCE_INPUTS` does (AFK-11802). */
export const OCCURRENCE_WAIT_CLAUSE =
  "`occurrence` — revived once afk records one after you wait, never by one before: a probe of a target answering under a version carrying a commit (`serves`), an alert group of a source going bad (`alert`), a delivery to a target judged into a state, with words its judgement holds (`judgement`), a person's look at a route of afk's (`route`), or an export of the product's record of changes (`export`)";

/** The `occurrence` field both `update_todo`'s `wait` and `wait_for` take, exactly one of its own fields. */
export function occurrenceField() {
  return z
    .object({
      serves: z
        .object({
          target: z.string().min(1).describe("One of the product's delivery targets, as list_deliveries lists it"),
          repo: z.string().min(1).describe("The repo whose commit it must serve"),
          commit: z.string().min(7).max(40).describe("The commit, its sha"),
        })
        .optional()
        .describe("A probe of that target answering under a version it received that carries the commit"),
      alert: z
        .object({
          source: z.enum(ALERT_SOURCE_KINDS).describe("The kind of the product's alert source, as read_alerts lists it"),
          label: z.string().min(1).optional().describe("Optional: that source's label, where the product has several of the kind"),
        })
        .optional()
        .describe("One of that source's alert groups going bad"),
      judgement: z
        .object({
          target: z.string().min(1).describe("One of the product's delivery targets"),
          state: z.enum(JUDGEMENT_STATES).describe("The state the delivery ends in, such as refused for a refused rollback"),
          words: z.string().min(1).max(MAX_JUDGEMENT_WORDS).optional().describe("Optional: a phrase its judgement holds, matched without case"),
        })
        .optional()
        .describe("A delivery to that target judged into that state"),
      route: z
        .object({
          route: z.string().min(1).describe("One of afk's own routes as its route readings name it, like /api/todos/[id]"),
          method: z.string().min(1).optional().describe(`Optional: one of ${ROUTE_METHODS.join(", ")}`),
        })
        .optional()
        .describe("A person's look at that route of afk's board"),
      export: z.literal(true).optional().describe("An Admin exporting the product's record of changes"),
    })
    .optional()
    .describe("An occurrence afk records, met once its record shows one after the wait was written, and never by one before: exactly one of serves, alert, judgement, route or export");
}
