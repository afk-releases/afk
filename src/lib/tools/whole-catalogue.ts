import { conversationTools, filingTools, tidyingTools } from "./conversations";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { putConnection, putUse } from "@/lib/store/bound/connections";
import { ROLE_JOBS, type RoleJob } from "@/lib/domain/jobs";
import { productSurface } from "@/lib/harness-mcp";
import type { Channels, Seat } from "@/lib/session-channels";
import { peerTools } from "./peers";
import { clientDocsTools, docsTools } from "./surfaces";
import { wikiTools } from "./wiki";
import type { HarnessTool } from "../harness-tool";

/** The surface each standing role's harness is filed under in the catalogue. */
export const ROLE_SURFACE: Record<RoleJob, string> = {
  product_manager: "pm",
  ux_manager: "ux",
  tech_lead: "tech",
  ops_manager: "ops",
  security_lead: "security",
  delivery_lead: "delivery",
  architect: "architect",
};

/** A product surface the catalogue probes: the seat, and the channels it is handed. */
interface Probe {
  surface: string;
  seat: Omit<Seat, "productId">;
  channels: Channels;
}

const noop = (() => {}) as never;

/**
 * A session that can be asked as an origin, as every exploration and role
 * is, with every optional channel wired so answer_questions, answer_stale,
 * ask_questions and the cards' writes are all served.
 */
const ORIGIN: Channels = {
  hooks: { answerQuestions: noop, answerStale: noop },
  ask: noop,
  command: noop,
  approvePolicy: noop,
  approveTool: noop,
  approveDelivery: noop,
};

/**
 * Every product seat the catalogue reads (AFK-1110): an exploration, a Do,
 * and each standing role with its role on. A seat is data, so a role's needs
 * no product with the role switched on in the store.
 */
export const PROBES: readonly Probe[] = [
  // An exploration: no todo, no epic. Its job is explore, since
  // update_product's client_id is served only to one (AFK-916).
  { surface: "explore", seat: { sessionId: "probe-explorer", job: "explore", rolesOn: [] }, channels: ORIGIN },
  // A Do on a todo, with the channels that serve ask_questions,
  // request_command, rest_until and end_session.
  {
    surface: "do",
    seat: { sessionId: "probe-do", todoId: "probe-todo", job: "do", rolesOn: [] },
    channels: {
      // A real Do answers for the todos it filed (doSessionHooks), so it is served answer_questions and answer_stale.
      hooks: { answerQuestions: noop, answerStale: noop, finish: noop, speaker: () => null, holdsCard: true },
      ask: noop,
      command: noop,
    },
  },
  // A Verify (AFK-1746): reads and record_verify, with no card, questions or consents. A change's, the widest
  // surface: a plan's or a range's is served the same less pinned_copy (AFK-6332).
  { surface: "verify", seat: { sessionId: "probe-verify", job: "verify", rolesOn: [], verifyKind: "change" }, channels: { hooks: { answerQuestions: noop, answerStale: noop } } },
  // A click op's driver (AFK-10220): its sign-in wait and its closing line, and nothing else.
  { surface: "click_op", seat: { sessionId: "probe-click-op", job: "click_op", rolesOn: [] }, channels: {} },
  // afk's go-ahead check (AFK-10942): the reads its prompt names, answer_questions and pass_on, on afk itself.
  { surface: "go_ahead", seat: { sessionId: "probe-go-ahead", job: "go_ahead", rolesOn: [], platform: true }, channels: { hooks: { answerQuestions: noop, answerStale: noop, passOn: noop } } },
  // Every standing role, on a product with it on (AFK-992, AFK-1189, AFK-1119),
  // on afk itself, so a role's tools served on afk alone are read too (AFK-2873).
  ...ROLE_JOBS.map((job) => ({
    surface: ROLE_SURFACE[job],
    seat: { sessionId: `probe-${job}`, job, rolesOn: [job], platform: true },
    channels: ORIGIN,
  })),
];

/**
 * The hand-run passes (AFK-2019): a codebase pass and a UX pass, on a
 * product with neither role on. They are not among `PROBES`, whose surfaces
 * the schema baseline records, since a pass is served an exploration's tools
 * bar the readings it judges by; the seat corpus (`seat-briefings.ts`) reads
 * them, because a pass hears an exploration's skills.
 */
export const PASS_PROBES: readonly Probe[] = (["architecture", "ux"] as const).map((job) => ({
  surface: `${job}-pass`,
  seat: { sessionId: `probe-${job}-pass`, job, rolesOn: [] },
  channels: ORIGIN,
}));

/**
 * Every tool afk serves, on every surface either MCP server hands out, for
 * the tests that hold the whole catalogue to something: that `strictSchema`
 * keeps every description (AFK-352), that no tool's input changes in a way a
 * session that loaded the last release's schema can no longer call
 * (AFK-783), the prose guards, and that every tool the source names is one
 * afk serves. It writes a client and a product to the store, so it runs
 * inside the suite.
 *
 * Each tool comes with the surface it is served on, since one name is served
 * on more than one with different inputs (`add_todo` is narrower on a Do
 * than on an exploration): `docs` is the store-wide front door, `client` an
 * in-app client session's, and the rest a product seat's (`PROBES`).
 */
export async function everySurface(): Promise<{ surface: string; tool: HarnessTool }[]> {
  const client = await createClient(`Probe client ${Math.random().toString(36).slice(2)}`);
  const product = await createProduct(`Probe product ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  // A wiki every session of the client reads, so its tools are served (AFK-9816): the row alone, no key, since no probe calls a tool.
  const wiki = crypto.randomUUID();
  await putConnection({ id: wiki, clientId: client.id, tool: "confluence", reach: "acme.atlassian.net", identity: { kind: "service", name: "afk-wiki" }, credentialRef: "probe", lapsesAt: null });
  await putUse({ id: crypto.randomUUID(), connectionId: wiki, productId: null, purpose: "read", scope: "PAY, OPS", public: false });
  const surfaces: [string, HarnessTool[]][] = [
    ["docs", docsTools],
    // A client's session is served the client's wiki tools beside its docs tools (AFK-9816).
    ["client", [...clientDocsTools(client.id, "probe-session", { answerQuestions: noop, answerStale: noop }, undefined, noop), ...(await wikiTools({ clientId: client.id }))]],
    // What a Kiro session's harness adds at spawn, its engine having no peer messaging of its own (AFK-6743).
    ["kiro", peerTools({ send: noop, list: noop })],
    // A filed conversation's reader at a client, its two tools alone (AFK-14297).
    ["conversation", conversationTools("probe-conversation")],
    // The same job in its tidying mode (AFK-14298): its two tools; its document reads are the client's own.
    ["tidying", tidyingTools("probe-tidying")],
    // And in its filing mode (AFK-14300): its own held file_request; its document reads are the client's own.
    ["filing", filingTools("probe-filing")],
    ...(await Promise.all(
      PROBES.map(async (probe): Promise<[string, HarnessTool[]]> => [
        probe.surface,
        await productSurface({ productId: product.id, ...probe.seat }, probe.channels),
      ]),
    )),
  ];
  return surfaces.flatMap(([surface, tools]) => tools.map((tool) => ({ surface, tool })));
}
