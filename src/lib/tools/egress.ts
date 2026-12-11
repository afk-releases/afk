import { z } from "zod";
import { getClient } from "../store/bound/clients";
import { getClientEgressEntry, getEgressEntry, listClientEgressEntries, listEgressEntries } from "../store/bound/egress";
import { listClientCredentials } from "../store/bound/credentials";
import { getProduct, getTodo, listProductsForClient } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { getSetting } from "../store/bound/settings";
import type { AllowListSpec, EgressChange } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import { sessionPushScope } from "../push-scope";
import { environmentOfHost } from "../gateway/environment-token";
import { allowListSpecSchema, ciKey, clientEntryProblem, describeSpec, entryProblem, normalHost, specOf } from "../gateway/allow-list";
import { clientBaseHosts } from "../gateway/base-hosts";
import { credentialVariables } from "../gateway/credential-variables";
import { visibleSuggestions } from "../gateway/suggestions";
import { declinedNext, egressHeldNext, holdEgressChange, unacceptedStandard } from "../guardrails/hold";
import { defTool, type HarnessTool } from "../harness-tool";

/** Whether the product's client shares its products' hosts with each other. */
async function sharesSiblings(product: Product): Promise<boolean> {
  return !(await getClient(product.clientId))?.productsApart && (await listProductsForClient(product.clientId)).length > 1;
}

/** `set_egress`'s and `remove_egress`'s `at`: the product's own list, or its client's (AFK-11819). */
const atSchema = z
  .enum(["product", "client"])
  .optional()
  .describe("product (unless named): this product's own list. client: the client's list, which every product of the client and the client's own sessions reach, putting in only a credential from the client's Credentials card");

/**
 * `set_egress`, `remove_egress` and `list_egress` (AFK-1006): a product's
 * allow-list, what its sessions may reach through their cell's egress
 * gateway, and its client's (AFK-11819), which every product of the client
 * reaches. Any session may propose a change to either; it is written only on
 * the proposing product's Security lead's approve, its verdict under the
 * Security standard (`guardrails/hold.ts`, AFK-2863).
 */
export function egressTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  const requireProduct = async () => {
    const product = await getProduct(opts.productId);
    if (!product) throw new Error(`no product ${opts.productId}`);
    return product;
  };

  /** The product's client as a change to its list names it. */
  const clientOf = async (product: Product) => {
    const client = await getClient(product.clientId);
    if (!client) throw new Error(`${product.name} has no client`);
    return { id: client.id, name: client.name };
  };

  /** The list a change is to: the product's own, or with at: client its client's (AFK-11819). */
  const listAt = (product: Product, at: "product" | "client" | undefined) =>
    at === "client"
      ? { client: true, of: { clientId: product.clientId }, whose: "client's ", current: (h: string, p: number) => getClientEgressEntry(product.clientId, h, p) }
      : { client: false, of: {}, whose: "", current: (h: string, p: number) => getEgressEntry(product.id, h, p) };

  /** Why an entry can't stand on that list, or null. */
  const problemAt = async (product: Product, client: boolean, { h, p, spec }: { h: string; p: number; spec: AllowListSpec }) =>
    client
      ? clientEntryProblem(h, p, spec, new Set((await listClientCredentials(product.clientId)).map((c) => c.envVar)))
      : entryProblem(h, p, spec, await credentialVariables(product), await environmentOfHost(product, h));

  const propose = async (product: Product, change: EgressChange): Promise<string> => {
    const session = await getSession(opts.sessionId);
    const scope = session ? await sessionPushScope(session, getTodo) : null;
    const ref = scope?.ref ?? opts.sessionId.slice(0, 8);
    const todoId = session?.altitude === "todo" && scope ? ((await getTodo(scope.ref))?.id ?? null) : null;
    const client = change.clientId ? { client: await clientOf(product) } : {};
    const verdict = await holdEgressChange({ ...change, by: ref }, { product, ref, todoId, sessionId: opts.sessionId, siblings: await sharesSiblings(product), ...client });
    if (verdict.kind === "declined") return JSON.stringify({ state: "declined", next: declinedNext(verdict.hold) });
    return JSON.stringify({ state: "held", hold: verdict.hold.id, next: egressHeldNext(verdict.hold, await unacceptedStandard(product.id)) });
  };

  return [
    defTool(
      "list_egress",
      "This product's allow-list: what its sessions may reach on the internet through the egress gateway in their cell, beside afk's base list. A host none of them lists is refused, and reached only through research. Each entry with its port, mode (tunnelled: on any port but 22 and 80 only TLS whose SNI names its host passes, its bytes unread; inspected: the gateway ends TLS to put a credential in or hold to method and path rules), its rules, the credentials it puts in (by variable; the session's own copy is a placeholder) and why it is there. Also: the client's own list (`client`), which every product of the client reaches, each entry as the product's own are, with `overridden` where the product's own entry on that host and port is used in its place; the hosts of the client's other products, which its sessions reach too (with their rules, never their credentials); afk's base list, as the cell serving the client is sent it; whether Reading CI is on; and hosts its research sessions keep fetching, suggested with the Security lead's verdict.",
      {},
      async () => {
        const product = await requireProduct();
        const ids = new Set((await listProductsForClient(product.clientId)).map((p) => p.id));
        const all = await listEgressEntries();
        const apart = (await getClient(product.clientId))?.productsApart ?? false;
        const show = (e: Omit<(typeof all)[number], "productId">) => ({ host: e.host, port: e.port, ...specOf(e), lines: describeSpec(specOf(e), e.port), why: e.why, added_by: e.addedBy });
        const own = all.filter((e) => e.productId === product.id);
        const ownKeys = new Set(own.map((e) => `${e.host}:${e.port}`));
        return JSON.stringify({
          reading_ci: (await getSetting(ciKey(product.id))) === "on",
          entries: own.map(show),
          client: (await listClientEgressEntries(product.clientId)).map((e) => ({ ...show(e), ...(ownKeys.has(`${e.host}:${e.port}`) ? { overridden: true } : {}) })),
          siblings: apart ? [] : all.filter((e) => e.productId !== product.id && ids.has(e.productId)).map((e) => ({ host: e.host, port: e.port, mode: e.mode, ...(e.rules?.length ? { rules: e.rules } : {}) })),
          base: await clientBaseHosts(product.clientId),
          suggestions: (await visibleSuggestions(product.id)).map((s) => ({ host: s.host, fetches: s.fetches, days: s.days, verdict: s.verdict ?? "not judged yet", why: s.why })),
        });
      },
    ),
    defTool(
      "set_egress",
      "Propose adding a host to this product's allow-list, or changing one, so its sessions reach it through the egress gateway in their cell; with at: client, to the client's list instead, which every product of the client and the client's own sessions reach, putting in only a credential from the client's Credentials card (never a product's, and never @environment), where every product needs the host. Nothing is written by this call: the change waits for the Security lead's verdict, which judges it against this product's Security standard; an approve writes it, and a change the standard can't accept yet waits on the user's answer to an amendment to the standard, or is declined. Ask for what the work needs and no more: tunnel a host that needs nothing put in; inspect one where the gateway must put a credential in (the product's own, by its variable on Settings › Credentials; or @environment, as a bearer on the host of the product's own environment in its cell, so its Dos drive that environment's board, afk-integration on a hub, with a token the hub mints) or where only some methods or paths should be allowed. A port other than 443 or 80 is tunnelled with nothing put in, reached through the proxy's CONNECT, and passes only TLS whose SNI names its host, so a protocol that carries no TLS (DNS on 53, WHOIS on 43) is refused; only SSH on 22 passes unread. Sessions on the client's other products reach it too, with its rules, never its credentials. Comes back `held` with the hold's id: where your work needs the host, make wait_for({ guardrail: true }) your last call, and you are revived with the verdict; on an approve it is already written. `declined` means exactly this change was declined, and says why.",
      {
        host: z.string().min(1).max(253).describe("The host: api.stripe.com, or *.example.com for a tunnelled suffix"),
        port: z.number().int().min(1).max(65535).optional().describe("443 unless named"),
        entry: allowListSpecSchema.describe("How it is reached"),
        why: z.string().min(1).max(300).describe("Why the product's sessions need it, in a line the approver and Settings show"),
        at: atSchema,
      },
      async ({ host, port, entry, why, at }) => {
        const product = await requireProduct();
        const h = normalHost(host);
        const p = port ?? 443;
        const spec = specOf(entry as AllowListSpec);
        const list = listAt(product, at);
        const problem = await problemAt(product, list.client, { h, p, spec });
        if (problem) throw new Error(problem);
        const current = await list.current(h, p);
        const before = current ? specOf(current) : null;
        if (before && JSON.stringify(before) === JSON.stringify(spec) && current!.why === why.trim()) {
          return JSON.stringify({ state: "unchanged", note: `${h}:${p} is already on the ${list.whose}allow-list exactly so` });
        }
        return propose(product, { action: current ? "change" : "add", productId: product.id, ...list.of, host: h, port: p, entry: spec, before, why: why.trim(), by: "" });
      },
    ),
    defTool(
      "remove_egress",
      "Propose taking a host off this product's allow-list, or with at: client off the client's. It waits for the Security lead's verdict like an addition. A person can also remove one of a product's at once from Settings.",
      {
        host: z.string().min(1).max(253),
        port: z.number().int().min(1).max(65535).optional().describe("443 unless named"),
        why: z.string().min(1).max(300).describe("Why it is no longer needed"),
        at: atSchema,
      },
      async ({ host, port, why, at }) => {
        const product = await requireProduct();
        const h = normalHost(host);
        const p = port ?? 443;
        const list = listAt(product, at);
        const current = await list.current(h, p);
        if (!current) throw new Error(`${h}:${p} is not on ${list.client ? (await clientOf(product)).name : product.name}'s allow-list`);
        return propose(product, { action: "remove", productId: product.id, ...list.of, host: h, port: p, entry: null, before: specOf(current), why: why.trim(), by: "" });
      },
    ),
  ];
}
