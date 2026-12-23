import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { setAtlassianFetchForTests } from "./atlassian";
import { confluenceAdapter } from "./confluence";
import type { ConnectionContext } from "./types";

/**
 * Confluence's publishing port (AFK-14487), on the v2 REST API at the site
 * the connection reaches (AFK-14883): the parent and its space checked by
 * the space's id against what the key sees, a page made and written at the
 * next version, and a file sent on v1, which alone takes one, as a form with
 * the header Confluence's API asks of a call that isn't a browser's.
 * Confluence's own refusals come back in its words. Every v1 path but the
 * upload answers 410, as Atlassian has removed them.
 */

const SITE = "acme.atlassian.net";
const CLOUD = "c10ud-1";
const WIKI = `https://api.atlassian.com/ex/confluence/${CLOUD}/wiki`;
const ctx: ConnectionContext = { tool: "confluence", place: `${SITE}/ARCH`, reach: SITE, credential: { value: "token" } };
const port = confluenceAdapter.publish!;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  json: Record<string, unknown> | null;
  form: FormData | null;
}
let calls: Call[] = [];
let answer: (c: Call) => { status: number; body: unknown } = () => ({ status: 404, body: {} });

beforeEach(() => {
  calls = [];
  setAtlassianFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/_edge/tenant_info")) return new Response(JSON.stringify({ cloudId: CLOUD }));
    const body = init?.body;
    const call: Call = {
      method: init?.method ?? "GET",
      url: url.replace(WIKI, ""),
      headers: (init?.headers ?? {}) as Record<string, string>,
      json: typeof body === "string" ? (JSON.parse(body) as Record<string, unknown>) : null,
      form: body instanceof FormData ? body : null,
    };
    calls.push(call);
    const kept = /^\/rest\/api\/content\/\d+\/child\/attachment$/.test(call.url);
    if (call.url.startsWith("/rest/api/") && !kept) return new Response(JSON.stringify({ statusCode: 410, message: "GoneException: This deprecated endpoint has been removed." }), { status: 410 });
    const { status, body: out } = answer(call);
    return new Response(JSON.stringify(out), { status });
  }) as typeof fetch);
});
afterAll(() => setAtlassianFetchForTests(null));

/** Page 90001 as v2 gives it: its space by id, who made its version by account id (AFK-14883). */
const PAGE = { id: "90001", title: "HLD", spaceId: "77001", version: { number: 3, createdAt: "2026-12-20T14:05:00.000Z", authorId: "priya-1" }, _links: { webui: "/spaces/ARCH/pages/90001" } };
const SPACES = { results: [{ id: 77001, key: "ARCH" }] };

describe("Confluence's publishing port (AFK-14487)", () => {
  it("checks the space, then the parent's own space, by id, by what the key sees", async () => {
    answer = (c) =>
      c.url === "/api/v2/spaces?keys=ARCH&limit=250"
        ? { status: 200, body: SPACES }
        : c.url === "/api/v2/pages/123456"
          ? { status: 200, body: { id: "123456", title: "Solution designs", spaceId: "77001" } }
          : c.url.startsWith("/api/v2/spaces?")
            ? { status: 200, body: { results: [] } }
            : { status: 404, body: {} };
    expect(await port.parent(ctx, "ARCH", "123456")).toEqual({ title: "Solution designs" });
    expect(calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual(["GET /api/v2/pages/123456", "GET /api/v2/spaces?keys=ARCH&limit=250"]);
    await expect(port.parent(ctx, "OPS", "123456")).rejects.toThrow("Confluence has no space OPS that afk's account can see.");
    await expect(port.parent(ctx, "ARCH", "77")).rejects.toThrow("There is no page 77 afk's account can see in ARCH.");
    // A page in another space is named by that space's key, read by its id.
    answer = (c) => (c.url.startsWith("/api/v2/spaces?") ? { status: 200, body: SPACES } : c.url === "/api/v2/spaces/88002" ? { status: 200, body: { id: 88002, key: "OPS" } } : { status: 200, body: { id: "77", title: "Runbooks", spaceId: "88002" } });
    await expect(port.parent(ctx, "ARCH", "77")).rejects.toThrow("Page 77 is in space OPS, not ARCH.");
    await expect(port.parent(ctx, "ARCH", "../77")).rejects.toThrow("../77 is not a Confluence page's id.");
  });

  it("reads a page's version, and who made it and when, by the account id v2 gives", async () => {
    answer = (c) =>
      c.url === "/api/v2/users-bulk"
        ? { status: 200, body: { results: [{ accountId: "priya-1", displayName: "Priya Shah" }] } }
        : c.url === "/api/v2/spaces/77001"
          ? { status: 200, body: { id: 77001, key: "ARCH" } }
          : { status: 200, body: PAGE };
    expect(await port.page(ctx, "90001")).toEqual({ version: 3, space: "ARCH", by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", url: `https://${SITE}/wiki/spaces/ARCH/pages/90001` });
    expect(calls[0].url).toBe("/api/v2/pages/90001?include-version=true");
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ url: "/api/v2/users-bulk", json: { accountIds: ["priya-1"] } });
    answer = () => ({ status: 404, body: {} });
    expect(await port.page(ctx, "90001")).toBeNull();
  });

  it("makes a page under its parent in its space by id, and writes it at the version it names, in storage format", async () => {
    answer = (c) => (c.url.startsWith("/api/v2/spaces?") ? { status: 200, body: SPACES } : { status: 200, body: { ...PAGE, version: { number: 1 } } });
    expect(await port.create(ctx, { space: "ARCH", parent: "123456", title: "HLD", body: "<p>x</p>" })).toEqual({ id: "90001", version: 1, url: `https://${SITE}/wiki/spaces/ARCH/pages/90001` });
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ url: "/api/v2/pages", json: { spaceId: "77001", status: "current", title: "HLD", parentId: "123456", body: { representation: "storage", value: "<p>x</p>" } } });
    answer = () => ({ status: 200, body: { ...PAGE, version: { number: 4 } } });
    expect(await port.update(ctx, { id: "90001", space: "ARCH", parent: "123456", title: "HLD", body: "<p>y</p>", version: 4 })).toMatchObject({ version: 4 });
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: "/api/v2/pages/90001", json: { id: "90001", status: "current", version: { number: 4 }, parentId: "123456", body: { representation: "storage", value: "<p>y</p>" } } });
  });

  it("sends a file as a form on v1, with the header that lets a call without a browser through", async () => {
    answer = () => ({ status: 200, body: { results: [] } });
    await port.attach(ctx, "90001", { name: "abc.png", bytes: new Uint8Array([0x89, 0x50]) });
    const [call] = calls;
    expect({ method: call.method, url: call.url, token: call.headers["x-atlassian-token"], type: call.headers["content-type"] }).toEqual({ method: "PUT", url: "/rest/api/content/90001/child/attachment", token: "no-check", type: undefined });
    const file = call.form!.get("file") as File;
    expect({ name: file.name, type: file.type, size: file.size }).toEqual({ name: "abc.png", type: "image/png", size: 2 });
  });

  it("gives Confluence's own refusal in its words, v2's list of errors among them", async () => {
    answer = (c) => (c.url.startsWith("/api/v2/spaces?") ? { status: 200, body: SPACES } : { status: 400, body: { errors: [{ status: 400, code: "INVALID_REQUEST_PARAMETER", title: "A page with this title already exists: A page already exists with the same TITLE in this space", detail: null }] } });
    await expect(port.create(ctx, { space: "ARCH", parent: "123456", title: "HLD", body: "" })).rejects.toThrow(/Making the page HLD in ARCH: Confluence said 400 A page with this title already exists/);
    answer = () => ({ status: 403, body: { message: "You don't have permission to add attachments" } });
    await expect(port.attach(ctx, "90001", { name: "abc.png", bytes: new Uint8Array(1) })).rejects.toThrow(/Confluence said 403 .*permission to add attachments/);
  });
});

describe("reading a published page's body back (AFK-14492)", () => {
  it("reads the page's storage, gives null where the page is gone, and refuses an id that isn't one", async () => {
    answer = (c) => (c.url === "/api/v2/pages/90001?body-format=storage" ? { status: 200, body: { ...PAGE, body: { storage: { representation: "storage", value: "<p>Edited.</p>" } } } } : { status: 404, body: {} });
    expect(await port.body(ctx, "90001", 1024)).toBe("<p>Edited.</p>");
    expect(await port.body(ctx, "90002", 1024)).toBeNull();
    await expect(port.body(ctx, "../x", 1024)).rejects.toThrow("../x is not a Confluence page's id.");
  });

  it("refuses an answer past the cap, as Confluence states it or as it arrives, holding no more of it", async () => {
    answer = () => ({ status: 200, body: { ...PAGE, body: { storage: { value: `<p>${"x".repeat(2000)}</p>` } } } });
    await expect(port.body(ctx, "90001", 1024)).rejects.toThrow(/^Page 90001 answered with \d+ bytes, past the 1024 afk reads back, so afk didn't read it\.$/);
    setAtlassianFetchForTests((async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/_edge/tenant_info")) return new Response(JSON.stringify({ cloudId: CLOUD }));
      return new Response("{}", { status: 200, headers: { "content-length": "999999" } });
    }) as typeof fetch);
    await expect(port.body(ctx, "90001", 1024)).rejects.toThrow("Page 90001 answered with 999999 bytes, past the 1024 afk reads back, so afk didn't read it.");
  });
});

describe("reading a page someone made by hand, to take it over (AFK-14937)", () => {
  it("reads its title, space, parent, who made it, and its version with who changed it last and when", async () => {
    const names: Record<string, string> = { "sam-1": "Sam Okafor", "priya-1": "Priya Shah" };
    answer = (c) =>
      c.url === "/api/v2/users-bulk"
        ? { status: 200, body: { results: [{ accountId: (c.json!.accountIds as string[])[0], displayName: names[(c.json!.accountIds as string[])[0]] }] } }
        : c.url === "/api/v2/spaces/77001"
          ? { status: 200, body: { id: 77001, key: "ARCH" } }
          : c.url === "/api/v2/pages/55501?include-version=true"
            ? { status: 200, body: { ...PAGE, id: "55501", title: "HLD (pasted)", parentId: "123456", authorId: "sam-1", _links: { webui: "/spaces/ARCH/pages/55501" } } }
            : { status: 404, body: {} };
    expect(await port.handPage(ctx, "55501")).toEqual({
      pageId: "55501",
      version: 3,
      title: "HLD (pasted)",
      space: "ARCH",
      parent: "123456",
      createdBy: "Sam Okafor",
      editedBy: "Priya Shah",
      editedAt: "2026-12-20T14:05:00.000Z",
      url: `https://${SITE}/wiki/spaces/ARCH/pages/55501`,
    });
    expect(await port.handPage(ctx, "55502")).toBeNull();
    await expect(port.handPage(ctx, "https://acme.atlassian.net/wiki/pages/55501")).rejects.toThrow("is not a Confluence page's id.");
  });
});
