import { afterEach, describe, expect, it } from "vitest";
import { createProduct, createProductRepo, getProduct } from "../store/bound/products";
import { createSession, setSessionRunner } from "../store/bound/sessions";
import { hashToken, linkFor, podServer, setAdopter, wirePodHello, type RunnerLink } from "../runner-link";
import { RUNNER_PROTOCOL, type RunnerHello } from "../runner-protocol";
import { productRecordTools } from "./product";
import type { TextTool } from "../harness-tool";

/*
 * get_context in a cell's pod (AFK-6160): a session there is briefed with its
 * pod's places, its boot moved by `podBoot`, and afk's origin as its runner's
 * way to the hub. Re-read, its context named the hub's own workspace and
 * afk's public origin instead, which its pod reaches neither of.
 */

const HUB = "https://hub.example";
const CELL = "http://afk-cell-agent.afk-cell-a.svc:8083";
const DIALLED: RunnerHello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: false };

// A pod's hello asks for its simulator sockets and notes its pages, which nothing here holds.
wirePodHello({ offerSockets: async () => {}, notePages: () => {} });

const links: RunnerLink[] = [];
const before = process.env.AFK_URL;
afterEach(async () => {
  for (const link of links.splice(0)) await link.retire().catch(() => {});
  if (before === undefined) delete process.env.AFK_URL;
  else process.env.AFK_URL = before;
});

/** A product with a repo, and a session on it whose runner said this hello. */
async function heard(hello: RunnerHello) {
  process.env.AFK_URL = HUB;
  const product = await createProduct(`Ctx${Math.round(performance.now() * 1000)}`);
  await createProductRepo(product.id, "app");
  const row = await createSession("product", product.id, "a context check");
  await setSessionRunner(row.id, hashToken("tok"));
  setAdopter(async () => true);
  const link = (await linkFor(row.id, "tok", hello))!;
  links.push(link);
  const tool = productRecordTools({ productId: product.id, sessionId: row.id, job: "do", rolesOn: [] }).find((t) => t.name === "get_context") as TextTool;
  return { product: (await getProduct(product.id))!, link, context: await tool.run({} as never) };
}

describe("get_context for a session in a cell's pod (AFK-6160)", () => {
  it("names the workspace, its repos and afk's remote where the pod has them, as its briefing does", async () => {
    const { product, link, context } = await heard({ ...DIALLED, port: 0, pull: true, server: `${CELL}/` });
    expect(link.server).toBe(CELL);
    expect(context).toContain("Workspace: /afk-disk/workspace — a container");
    expect(context).toContain("Path: /afk-disk/workspace/app");
    expect(context).toContain(`afk's remote: ${CELL}/git/${product.slug}/app.git`);
    expect(context).not.toContain(product.workspacePath);
    expect(context).not.toContain(HUB);
  });

  it("moves the workspace alone where its runner named no way to the hub", async () => {
    const { product, context } = await heard({ ...DIALLED, port: 0, pull: true });
    expect(context).toContain("Path: /afk-disk/workspace/app");
    expect(context).toContain(`afk's remote: ${HUB}/git/${product.slug}/app.git`);
  });

  it("is the hub's own for a session its server dials", async () => {
    const { product, link, context } = await heard({ ...DIALLED, server: CELL });
    expect(link.server).toBeNull();
    expect(context).toContain(`Workspace: ${product.workspacePath}`);
    expect(context).toContain(`afk's remote: ${HUB}/git/${product.slug}/app.git`);
  });
});

describe("a pulling runner's way to the hub", () => {
  it("is taken only as an http(s) origin", () => {
    expect(podServer(`${CELL}/x`)).toBe(CELL);
    expect(podServer("file:///etc/passwd")).toBeNull();
    expect(podServer("not a url")).toBeNull();
    expect(podServer(7)).toBeNull();
  });
});

describe("goals past what a briefing carries (AFK-8984)", () => {
  it("cuts them in the briefing, marked, and get_context reads them whole and says so", async () => {
    const { updateProduct } = await import("../store/bound/products");
    const { assembleProductContext } = await import("../context");
    const product = await createProduct(`Goals${Math.round(performance.now() * 1000)}`);
    const ask = `${"g".repeat(6_000)}THE TAIL`;
    await updateProduct(product.id, { ask });
    const briefing = await assembleProductContext(product.id);
    expect(briefing).not.toContain("THE TAIL");
    expect(briefing).toContain("…(truncated)");
    const row = await createSession("product", product.id, "a goals check");
    const tool = productRecordTools({ productId: product.id, sessionId: row.id, job: "do", rolesOn: [] }).find((t) => t.name === "get_context") as TextTool;
    const whole = await tool.run({} as never);
    expect(whole).toContain(ask);
    expect(whole).not.toContain("…(truncated)");
    // Its description tells a session the goals come whole there, where the briefing cut them.
    expect(tool.description).toContain("with the goals whole where the briefing cut them");
  });
});
