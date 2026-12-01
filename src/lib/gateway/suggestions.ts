import { judgeEgressSuggestion, listClientEgressEntries, listEgressEntries, listEgressSuggestions, markSuggestionsAsked, noteEgressSuggestion, researchHostCounts, unmarkSuggestionsAsked } from "../store/bound/egress";
import { getProduct, listProductsForClient } from "../store/bound/products";
import type { EgressEntryRecord, EgressSuggestion } from "../domain/delivery-chains";
import { BASE_LIST } from "./base-list";
import { egressJudgeTask } from "../wakes";
import { log } from "../log";
import { withStamp } from "../told-stamp";

/**
 * Suggestions from research logs (AFK-1006): a host a product's research
 * sessions keep fetching is offered for its allow-list, so its Dos can reach
 * it themselves. The Security lead judges each, since only a host that is a
 * poor way to leak data qualifies: official documentation and registries,
 * never pastes or request loggers. One it judges unsafe isn't shown; one it
 * hasn't judged yet is, marked so, since adding it still takes a Guardrail
 * approver.
 */

/** At least this many fetches… */
export const SUGGEST_FETCHES = 3;
/** …on at least this many days… */
export const SUGGEST_DAYS = 2;
/** …within this window. */
const WINDOW_MS = 30 * 24 * 3600_000;

/** Whether `pattern` (a host, or `*.example.com`) names `host`. */
export function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
  return pattern === host;
}

/** Whether a product's sessions reach `host` on 443 already: the base list, or its client's lists. */
function listed(host: string, patterns: string[]): boolean {
  return patterns.some((p) => hostMatches(p, host));
}

/**
 * The hosts a product's sessions reach on 443 already: the base list, every
 * product of its client's list, and the client's own list (AFK-12254), read
 * only where the product is found, since no id lists every client's.
 */
async function listedHosts(productId: string, entries?: EgressEntryRecord[]): Promise<string[]> {
  const product = await getProduct(productId);
  const ids = product ? new Set((await listProductsForClient(product.clientId)).map((p) => p.id)) : new Set([productId]);
  const client = product ? await listClientEgressEntries(product.clientId) : [];
  return [
    ...BASE_LIST.map((e) => e.host),
    ...(entries ?? (await listEgressEntries())).filter((e) => ids.has(e.productId) && e.port === 443).map((e) => e.host),
    ...client.filter((e) => e.port === 443).map((e) => e.host),
  ];
}

/**
 * Count research fetches, note every host past the threshold that no list
 * already names, and wake each product's Security lead about the ones new
 * to it. Returns the fresh ones, per product.
 */
export async function findSuggestions(now = Date.now()): Promise<Map<string, string[]>> {
  const counts = await researchHostCounts(new Date(now - WINDOW_MS).toISOString());
  const entries = await listEgressEntries();
  const fresh = new Map<string, string[]>();
  const known = new Map<string, string[]>();
  for (const c of counts) {
    if (c.fetches < SUGGEST_FETCHES || c.days < SUGGEST_DAYS) continue;
    if (!known.has(c.productId)) known.set(c.productId, await listedHosts(c.productId, entries));
    if (listed(c.host, known.get(c.productId)!)) continue;
    const { fresh: isNew } = await noteEgressSuggestion(c);
    if (isNew) fresh.set(c.productId, [...(fresh.get(c.productId) ?? []), c.host]);
  }
  return fresh;
}

const JUDGE_LABEL = "Allow-list suggestions";

/** Wake a product's Security lead to judge its unjudged, unasked suggestions; stamped once a wake went out. */
export async function askToJudge(productId: string): Promise<boolean> {
  const product = await getProduct(productId);
  if (!product?.rolesOn.includes("security_lead")) return false;
  const waiting = (await listEgressSuggestions(productId)).filter((s) => !s.verdict && !s.askedAt && !s.dismissedAt);
  if (!waiting.length) return false;
  const { roleWakes } = await import("../role-wakes");
  const task = egressJudgeTask(product.name, waiting);
  // Stamped once told or woken, the run after a hold included (AFK-2018):
  // one that comes to nothing leaves them for the next ask. The event
  // carries the stamp, so a restart that takes the woken session before its
  // first turn puts it back (AFK-5661).
  let ok = false;
  const hosts = waiting.map((s) => s.host);
  let at = new Date().toISOString();
  await roleWakes.tell(
    { roleOf: { productId, job: "security_lead" } },
    async () => {
      at = new Date().toISOString();
      return { message: task, event: withStamp("egress_suggestions", { hosts, label: JUDGE_LABEL }, { kind: "egress-asked", hosts, at }) };
    },
    {
      key: "egress_suggestions",
      ifAway: "wake",
      wake: { label: JUDGE_LABEL, attended: false },
      settled: async (r) => {
        // A wake whose session never came up (AFK-2569) leaves them for the next ask.
        if ("refused" in r && r.refused === "start-failed") {
          await unmarkSuggestionsAsked(productId, hosts);
          return;
        }
        if (!("told" in r || "woke" in r)) return;
        ok = true;
        await markSuggestionsAsked(productId, hosts, at);
      },
    },
  );
  return ok;
}

/** The Security lead's verdict on a suggested host. */
export async function judgeSuggestion(productId: string, host: string, verdict: "safe" | "unsafe", why: string): Promise<EgressSuggestion> {
  const judged = await judgeEgressSuggestion(productId, host.trim().toLowerCase(), verdict, why.trim());
  if (!judged) throw new Error(`${host} is not a suggested host on this product`);
  return judged;
}

/** What Settings offers: not dismissed, not judged unsafe, and not listed since. */
export async function visibleSuggestions(productId: string): Promise<EgressSuggestion[]> {
  const hosts = await listedHosts(productId);
  return (await listEgressSuggestions(productId)).filter((s) => !s.dismissedAt && s.verdict !== "unsafe" && !listed(s.host, hosts));
}

/** The sweep: find new suggestions, and ask each product's Security lead about what it hasn't been asked. */
export async function sweepSuggestions(now = Date.now()): Promise<void> {
  await findSuggestions(now);
  const products = new Set((await listEgressSuggestions()).filter((s) => !s.verdict && !s.askedAt && !s.dismissedAt).map((s) => s.productId));
  for (const id of products) await askToJudge(id).catch((e) => log.warn("gateway", `the Security lead wasn't asked about suggestions: ${(e as Error).message}`));
}
