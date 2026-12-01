import { z } from "zod";
import { getClient } from "../store/bound/clients";
import { declaredPlatformsFor, getDeclaredPlatform, removeDeclaredPlatform } from "../store/bound/click-op-platforms";
import { recordDecision } from "../store/bound/audit";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import type { Product } from "../domain/products";
import { sessionPushScope } from "../push-scope";
import { CLICK_OP_PLATFORMS, declarationProblem, HOST_KINDS, INSPECT_METHODS, KEY_CHAR_SETS, hostLine, platformChangeWhat, PLATFORM_NAME_MAX, type AccountReading, type DeclaredAt, type DeclaredHost, type DeclaredPlatform, type KeyShape, type PlatformChange, type PlatformSpec } from "../click-op-platforms";
import { boardOrigin } from "../click-op-plan";
import { declaredStandInOrigin } from "../click-op-declared";
import { declaredPlatformsOn } from "../click-ops-switch";
import { afkOwnHosts } from "../guardrails/research-fetch";
import { declinedNext, holdPlatformChange, platformHeldNext, platformNameClash, unacceptedStandard } from "../guardrails/hold";
import { platformSpecText } from "../store/click-op-platforms";
import { defTool, type HarnessTool } from "../harness-tool";
import { KEY_MAX, KEY_MIN, KEY_SHAPES_MAX, keyShapeText } from "../domain/click-op-platforms";

const READING = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("meta"), name: z.string().min(1).max(64).describe("The meta tag's name, a plain identifier: user-login") }),
    z.object({ kind: z.literal("text"), selector: z.string().min(1).max(200).describe("A CSS selector for the element whose text is the account") }),
    z.object({ kind: z.literal("json"), path: z.array(z.string().min(1).max(64)).min(1).max(8).describe("The field's path in the page's JSON: [\"user\", \"username\"]") }),
  ])
  .describe("How afk's code reads the signed-in account from that page: a meta tag's content, an element's text, or a JSON field");

const HOST = z.object({
  host: z.string().min(1).max(253).describe("The exact host: no scheme, port, path or wildcard"),
  kind: z.enum(HOST_KINDS).describe("own: the platform's own sign-in, console or asset host; sign_in: a sign-in provider on another domain it hands off to; challenge: a bot-challenge service its pages load; asset: a third-party font or asset host its pages need to render"),
  inspect: z
    .object({
      methods: z.array(z.enum(INSPECT_METHODS)).min(1).describe("The methods it admits"),
      paths: z.array(z.string().min(1).max(200)).min(1).max(10).describe("The path prefixes it admits: /recaptcha/"),
    })
    .optional()
    .describe("Only for a host that serves more than its kind names (www.google.com for reCAPTCHA): the gateway inspects it and admits only these; every other host is tunnelled"),
});

const KEY_SHAPE = z.object({
  prefix: z.string().min(3).max(32).describe("The literal prefix every such key starts with, 3 to 32 letters, digits, _, . or -: sk_live_"),
  chars: z.enum(KEY_CHAR_SETS).describe("The characters after the prefix: alphanumeric (A-Z a-z 0-9), lower_alphanumeric (a-z 0-9), hex (0-9 a-f A-F), base64url (A-Z a-z 0-9 _ -) or base64 (A-Z a-z 0-9 + /)"),
  min: z.number().int().min(KEY_MIN).max(KEY_MAX).describe(`The fewest characters after the prefix, ${KEY_MIN} at least`),
  max: z.number().int().min(KEY_MIN).max(KEY_MAX).describe(`The most characters after the prefix, ${KEY_MAX} at most`),
});

/** The id of an open todo of this product, by ref, which a proposal names in `for` (AFK-11818). */
async function openTodoOn(productId: string, ref: string): Promise<string> {
  const todo = await getTodo(ref);
  if (todo?.productId !== productId || todo.state !== "open") throw new Error(`no open todo ${ref} on this product`);
  return todo.id;
}

/**
 * `propose_click_op_platform`, `remove_click_op_platform` and
 * `list_click_op_platforms` (AFK-11816, part 1 of AFK-11782's plan, the
 * Security standard's *Click ops*): the click-op platforms a product or its
 * client declares beside afk's own. A declaration is written only on the
 * Security lead's approve of the proposing product, its verdict under that
 * product's Security standard (`guardrails/hold.ts`); a removal is written
 * at once.
 */
export function clickOpPlatformTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  const requireProduct = async (): Promise<Product> => {
    const product = await getProduct(opts.productId);
    if (!product) throw new Error(`no product ${opts.productId}`);
    return product;
  };

  /** Where a declaration goes: this product, or its client. */
  const placeOf = async (product: Product, at: "product" | "client"): Promise<DeclaredAt> => {
    if (at === "product") return { scope: "product", id: product.id, name: product.name };
    const client = await getClient(product.clientId);
    if (!client) throw new Error(`${product.name}'s client is gone`);
    return { scope: "client", id: client.id, name: client.name };
  };

  /** Who is asking: the session's ref, and its todo where it is on one. */
  const asker = async () => {
    const session = await getSession(opts.sessionId);
    const scope = session ? await sessionPushScope(session, getTodo) : null;
    const ref = scope?.ref ?? opts.sessionId.slice(0, 8);
    const todoId = session?.altitude === "todo" && scope ? ((await getTodo(scope.ref))?.id ?? null) : null;
    return { ref, todoId };
  };

  return [
    defTool(
      "list_click_op_platforms",
      "The platforms a click op on this product may name: afk's own, with their hosts, then those this product's client declares and those this product declares, each with its pages, how afk reads the signed-in account, its hosts by kind and who proposed and approved it. Also whether declared platforms are on: while they are off, a click op on a declared platform is refused at file_ask and at Approve.",
      {},
      async () => {
        const product = await requireProduct();
        const show = (d: Awaited<ReturnType<typeof declaredPlatformsFor>>[number]) => ({
          name: d.name,
          declared_at: d.at.scope === "client" ? `client ${d.at.name}` : `product ${d.at.name}`,
          sign_in: d.signIn,
          account: d.account,
          sign_out: d.signOut,
          hosts: d.hosts.map(hostLine),
          ...(d.keyShapes?.length ? { key_shapes: d.keyShapes.map(keyShapeText) } : {}),
          why: d.why,
          proposed_by: d.proposedBy,
          approved_by: `${d.approvedBy.name}'s Security lead`,
          approved_at: d.approvedAt,
        });
        const declared = await declaredPlatformsFor(product.id);
        return JSON.stringify({
          declared_platforms_on: await declaredPlatformsOn(),
          afk_own: CLICK_OP_PLATFORMS.map((p) => ({ name: p.name, hosts: p.hosts, ...(p.ownHosts ? { hosts_a_click_op_names: p.ownHosts } : {}) })),
          client: declared.filter((d) => d.at.scope === "client").map(show),
          product: declared.filter((d) => d.at.scope === "product").map(show),
        });
      },
    ),
    defTool(
      "propose_click_op_platform",
      `Propose declaring a platform a click op may act on, beside afk's own, or changing one declared: at this product, or at its client, which every product of the client may then name. Nothing is written by this call: the declaration waits for the verdict of this product's Security lead under its Security standard, and an approve writes it. Read every host from the platform's own pages first, through your research session loading its sign-in page and listing every host it requests, never by guessing; the hosts a console needs after sign-in show in the gateway's log of a first run, and a declaration is changed by proposing it again. A platform names its sign-in page, the page afk reads the signed-in account from and how, and its sign-out, each https on one of its hosts. Each host is exact and of one kind: own, sign_in, challenge or asset; never an analytics, advertising, chat or error-reporting host. Inspect only a host that serves more than its kind names, to that service's paths. Where a click op on it will keep a key its pages show once, name the key's shape in key_shapes, read from the platform's own documentation of its keys: afk's redaction hides a key of that shape from every snapshot before the driver reads it, and a click op on a platform with no shape keeps no key. Refused before any hold: a name afk's own platforms have or another declaration of the client or its products has, a page off its hosts or not https, an account reading afk can't take, a host that isn't exact or is an afk board's, a key shape outside the form. Comes back \`held\` with the hold's id: where your work needs it, make wait_for({ guardrail: true }) your last call. Proposing for another session's work, as the ops manager does for a Do's act, name its todo in \`for\`: the verdict goes to that todo's Do, which waits on it and asks again once it is written. \`declined\` means exactly this declaration was declined, and says why.`,
      {
        name: z.string().min(1).max(PLATFORM_NAME_MAX).describe(`The platform's name, as a click op names it: ${PLATFORM_NAME_MAX} characters at most`),
        at: z.enum(["product", "client"]).optional().describe("Where it is declared: this product (the default), or its client, so every product of the client may name it"),
        sign_in: z.string().min(1).max(2000).describe("Where its sign-in opens: an https URL on one of its hosts"),
        account: z.object({ url: z.string().min(1).max(2000).describe("The page that shows the signed-in account alone"), read: READING }),
        sign_out: z.object({
          url: z.string().min(1).max(2000).describe("Its sign-out page"),
          press: z.string().min(1).max(200).optional().describe("A CSS selector for the button afk presses there, where the page asks for one"),
        }),
        hosts: z.array(HOST).min(1).max(30).describe("Every host its sign-in and console load, each with its kind"),
        key_shapes: z
          .array(KEY_SHAPE)
          .min(1)
          .max(KEY_SHAPES_MAX)
          .optional()
          .describe("The shapes of the keys its pages show once, where a click op on it keeps one: a literal prefix, then a run of one named set of characters, of a length range. Never a free pattern; a key with no fixed prefix can't be named"),
        why: z.string().min(1).max(300).describe("What click ops on it are for, in a line the Security lead and Settings show"),
        for: z.string().min(1).max(40).optional().describe("The ref of this product's open todo whose work needs the platform: its Do hears the verdict, in place of your own todo's"),
      },
      async (args) => {
        const product = await requireProduct();
        const forTodo = args.for ? await openTodoOn(product.id, args.for) : null;
        const at = await placeOf(product, args.at ?? "product");
        const spec = specOf(args);
        const name = args.name.trim();
        await refuseBeforeHold(name, spec, at);
        const current = await getDeclaredPlatform(at, name);
        const why = args.why.trim();
        if (sameAs(current, { name, spec, why })) return JSON.stringify({ state: "unchanged", note: `${name} is already declared at ${at.name} exactly so` });
        const { ref, todoId: own } = await asker();
        const todoId = forTodo ?? own;
        const change: PlatformChange = { action: current ? "change" : "add", name, at, spec, before: current, why, by: ref };
        const verdict = await holdPlatformChange(change, { product, ref, todoId, sessionId: opts.sessionId });
        if (verdict.kind === "declined") return JSON.stringify({ state: "declined", next: declinedNext(verdict.hold) });
        return JSON.stringify({ state: "held", hold: verdict.hold.id, next: platformHeldNext(verdict.hold, await unacceptedStandard(product.id)) });
      },
    ),
    defTool(
      "remove_click_op_platform",
      "Take a declared click-op platform off this product, or off its client. Written at once, with no verdict: a removal only narrows where afk's browser goes. A click op filed on it can then no longer be approved, and is done from its steps.",
      {
        name: z.string().min(1).max(PLATFORM_NAME_MAX),
        at: z.enum(["product", "client"]).optional().describe("Where it is declared: this product (the default), or its client"),
        why: z.string().min(1).max(300).describe("Why it is no longer needed"),
      },
      async (args) => {
        const product = await requireProduct();
        const at = await placeOf(product, args.at ?? "product");
        const current = await getDeclaredPlatform(at, args.name);
        if (!current) throw new Error(`${at.name} declares no click-op platform called ${args.name.trim()}`);
        await removeDeclaredPlatform(at, current.name);
        const { ref } = await asker();
        await recordDecision({
          person: null,
          personName: ref,
          asRole: "Session",
          asSource: `the session ${ref} on ${product.name}`,
          kind: "setting",
          verdict: null,
          what: `${platformChangeWhat("remove", current.name, at.name)}: ${args.why.trim()}`,
          on: ref,
          clientId: product.clientId,
          productId: product.id,
          gate: null,
          group: null,
          policyDocId: null,
          policyAcceptedAt: null,
        });
        return JSON.stringify({ state: "removed", note: `${current.name} is no longer a click-op platform of ${at.name}` });
      },
    ),
  ];
}

/** A declaration as the tool takes it, as the store keeps it: hosts lower-cased, and only the fields it names. */
function specOf(args: {
  sign_in: string;
  account: { url: string; read: AccountReading };
  sign_out: { url: string; press?: string };
  hosts: { host: string; kind: DeclaredHost["kind"]; inspect?: { methods: string[]; paths: string[] } }[];
  key_shapes?: KeyShape[];
}): PlatformSpec {
  return {
    signIn: args.sign_in.trim(),
    account: { url: args.account.url.trim(), read: args.account.read },
    signOut: { url: args.sign_out.url.trim(), ...(args.sign_out.press ? { press: args.sign_out.press.trim() } : {}) },
    hosts: args.hosts.map((h) => ({ host: h.host.trim().toLowerCase().replace(/\.$/, ""), kind: h.kind, ...(h.inspect ? { inspect: { methods: [...h.inspect.methods], paths: [...h.inspect.paths] } } : {}) })),
    ...(args.key_shapes?.length ? { keyShapes: args.key_shapes.map((k) => ({ prefix: k.prefix, chars: k.chars, min: k.min, max: k.max })) } : {}),
  };
}

/** Refuse a declaration before any hold: its shape (`declarationProblem`), then a name it would take over (`platformNameClash`). */
async function refuseBeforeHold(name: string, spec: PlatformSpec, at: DeclaredAt): Promise<void> {
  const origin = boardOrigin();
  const afkHosts = afkOwnHosts([origin, process.env.AFK_URL, ...(process.env.AFK_BOARD_ORIGIN?.split(",") ?? [])]);
  const problem = declarationProblem(name, spec, { afkHosts, standInOrigin: declaredStandInOrigin(origin) });
  if (problem) throw new Error(problem);
  const clash = await platformNameClash({ name, at });
  if (clash) throw new Error(clash);
}

/** Whether a declaration already stands exactly as proposed. */
function sameAs(current: DeclaredPlatform | null, wanted: { name: string; spec: PlatformSpec; why: string }): boolean {
  if (!current) return false;
  return platformSpecText(current) === platformSpecText(wanted.spec) && `${current.name}\n${current.why}` === `${wanted.name}\n${wanted.why}`;
}
