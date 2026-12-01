import { z } from "zod";
import type { AlertSourceEntry, AlertSourceRow } from "../store/alert-poll";
import type { OpsPolicyReading } from "../ops-wakes-types";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The ops manager's own hand on its product's alert sources (AFK-2877, P5
 * of AFK-2852's plan): it adds, changes and removes the sources the alert
 * poll reads, with no card, since a source only reads. It never chooses
 * where a credential goes: there is no address among the inputs. Grafana's
 * base URL is the Credentials card's `GRAFANA_URL`, checked here and again
 * before each poll's fetch, and Healthchecks and UptimeRobot are read at
 * their collectors' fixed hosts. afk's own kinds are afk's to make.
 */

/** The kinds a session may set: those read from outside, each with the credential it is read with. */
export const SETTABLE_KINDS = ["grafana", "healthchecks", "uptimerobot"] as const;
type SettableKind = (typeof SETTABLE_KINDS)[number];

export interface AlertSourceToolWorld {
  listAlertSources: (productId: string) => Promise<AlertSourceRow[]>;
  upsertAlertSource: (entry: AlertSourceEntry) => Promise<AlertSourceRow>;
  deleteAlertSource: (productId: string, kind: SettableKind, label: string) => Promise<boolean>;
  /** The product's Ops policy as the sweeps read it: the places are its accepted `serves:` lines. */
  readPolicy: (productId: string) => Promise<OpsPolicyReading>;
  /** Whether the card holds the variable for the alert poll or the ops manager, its value unread. */
  cardHolds: (productId: string, envVar: string) => Promise<boolean>;
  /** The card's value of `GRAFANA_URL`, or undefined. */
  readGrafanaUrl: (productId: string) => Promise<string | undefined>;
  /** Why the address can't be where the token goes, or null. */
  grafanaUrlRefusal: (url: string | undefined) => Promise<string | null>;
}

const CREDENTIAL: Record<SettableKind, string> = {
  grafana: "GRAFANA_API_TOKEN",
  healthchecks: "HEALTHCHECKS_API_KEY",
  uptimerobot: "UPTIMEROBOT_API_KEY",
};

const view = (s: AlertSourceRow) => ({ kind: s.kind, label: s.label, place: s.place, filter: s.filter, enabled: s.enabled });

async function platformWorld(): Promise<AlertSourceToolWorld> {
  const db = { ...(await import("../store/bound/alert-poll")) };
  const { platformOpsWorld, readOpsPolicy } = await import("../ops-wakes");
  const { cardHolds, readCardValues, ownHosts, GRAFANA_URL_VAR } = await import("../alert-poll-sweep");
  const { grafanaUrlRefusal } = await import("../alert-collectors/address");
  return {
    listAlertSources: db.listAlertSources,
    upsertAlertSource: db.upsertAlertSource,
    deleteAlertSource: db.deleteAlertSource,
    readPolicy: (productId) => readOpsPolicy(productId, platformOpsWorld),
    cardHolds,
    readGrafanaUrl: async (productId) => (await readCardValues(productId, [GRAFANA_URL_VAR]))[GRAFANA_URL_VAR],
    grafanaUrlRefusal: (url) => grafanaUrlRefusal(url, ownHosts()),
  };
}

export function alertSourceTools(productId: string, worldOf: () => Promise<AlertSourceToolWorld> = platformWorld): HarnessTool[] {
  return [
    defTool(
      "set_alert_source",
      "Add or change one of this product's alert sources, which your alert poll reads every 5 minutes: a Grafana instance's alert rules, a Healthchecks project's checks, or an UptimeRobot account's monitors. A source is keyed by kind and label, and a field you leave out keeps its value. `place` names the place the source watches, one your accepted Ops policy names with `serves:`, or null for none. There is no address among the inputs, and never will be: afk's server sends the product's credential to the source, so where it goes is a person's to set. Grafana's base URL is the product's Credentials card entry GRAFANA_URL, which a person enters beside GRAFANA_API_TOKEN; it must be https, carry no user, query or fragment, and name and resolve to no loopback, private, link-local or cluster address, and is checked again before each poll. Healthchecks and UptimeRobot are read at their own fixed hosts. A grafana source is refused while GRAFANA_URL is missing or refused. A source whose credential (GRAFANA_API_TOKEN, HEALTHCHECKS_API_KEY or UPTIMEROBOT_API_KEY) is missing from the card is written, the answer says so, and the poll skips it until the credential is there: a credential only the user can make is the wall, so file the ask for it. afk's own kinds (vm_disk, place_down and the rest) are afk's to make, and refused here.",
      {
        kind: z.enum(SETTABLE_KINDS).describe("What the source is"),
        label: z.string().trim().min(1).max(120).describe("Its name among this product's sources of that kind; with the kind, the source's key"),
        place: z.string().min(1).nullable().optional().describe("The place it watches: one your accepted Ops policy names with `serves:`, or null for none"),
        filter: z.string().max(500).nullable().optional().describe("Only the groups whose name contains this: a Grafana folder, a Healthchecks tag, an UptimeRobot monitor name. Null reads them all"),
        enabled: z.boolean().optional().describe("Whether the poll reads it; a new source is on"),
      },
      async (args) => {
        const world = await worldOf();
        if (args.place) {
          const policy = await world.readPolicy(productId);
          const serves = policy.status === "accepted" ? (policy.schedule?.serves ?? []) : [];
          if (!serves.includes(args.place)) {
            throw new Error(
              serves.length > 0
                ? `${args.place} isn't a place your accepted Ops policy serves; it names ${serves.join(", ")}`
                : `${args.place} isn't a place your accepted Ops policy serves: it names none with serves:`,
            );
          }
        }
        if (args.kind === "grafana") {
          const refused = await world.grafanaUrlRefusal(await world.readGrafanaUrl(productId));
          if (refused) throw new Error(`Not set: ${refused}. A person enters GRAFANA_URL on the product's Credentials card, beside GRAFANA_API_TOKEN.`);
        }
        const source = await world.upsertAlertSource({
          productId,
          kind: args.kind,
          label: args.label,
          ...(args.place !== undefined ? { place: args.place } : {}),
          ...(args.filter !== undefined ? { filter: args.filter } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        });
        const envVar = CREDENTIAL[args.kind];
        const missing = !(await world.cardHolds(productId, envVar));
        return JSON.stringify({
          source: view(source),
          ...(missing
            ? {
                credentialMissing: envVar,
                note: `${envVar} isn't on the product's Credentials card for the alert poll or the ops manager, so the poll skips this source until it is. Only the user can make it: file the ask for it.`,
              }
            : {}),
        });
      },
    ),
    defTool(
      "remove_alert_source",
      "Remove one of this product's alert sources, by kind and label, and with it what your poll last read of it. afk's own kinds are afk's, and refused here; disable one of yours with set_alert_source's `enabled` instead of removing it where you mean to bring it back.",
      {
        kind: z.enum(SETTABLE_KINDS).describe("What the source is"),
        label: z.string().trim().min(1).max(120).describe("Its label, as set_alert_source set it"),
      },
      async (args) => {
        const world = await worldOf();
        if (!(await world.deleteAlertSource(productId, args.kind, args.label))) {
          const left = (await world.listAlertSources(productId)).filter((s) => (SETTABLE_KINDS as readonly string[]).includes(s.kind));
          throw new Error(
            `No ${args.kind} source is labelled "${args.label}". ${left.length > 0 ? `This product's are: ${left.map((s) => `${s.kind} "${s.label}"`).join(", ")}.` : "This product has none of those kinds."}`,
          );
        }
        return JSON.stringify({ removed: { kind: args.kind, label: args.label } });
      },
    ),
  ];
}
