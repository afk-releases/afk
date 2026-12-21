import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { setAtlassianFetchForTests } from "./atlassian";
import { confluenceAdapter } from "./confluence";
import type { ConnectionContext } from "./types";

/**
 * Confluence's publishing port (AFK-14487), on the v1 REST API at the site
 * the connection reaches: the parent and its space checked against what
 * the key sees, a page made and written at the next version, and a file
 * sent as a form with the header Confluence's API asks of a call that isn't
 * a browser's. Confluence's own refusals come back in its words.
 */

const SITE = "acme.atlassian.net";
const CLOUD = "c10ud-1";
const WIKI = `https://api.atlassian.com/ex/confluence/${CLOUD}/wiki/rest/api`;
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
    const { status, body: out } = answer(call);
    return new Response(JSON.stringify(out), { status });
  }) as typeof fetch);
});
afterAll(() => setAtlassianFetchForTests(null));

const PAGE = { id: "90001", title: "HLD", space: { key: "ARCH" }, version: { number: 3, when: "2026-12-20T14:05:00.000Z", by: { displayName: "Priya Shah" } }, _links: { base: `https://${SITE}/wiki`, webui: "/spaces/ARCH/pages/90001" } };

describe("Confluence's publishing port (AFK-14487)", () => {
  it("checks the space, then the parent's own space, by what the key sees", async () => {
    answer = (c) => (c.url === "/space/ARCH" ? { status: 200, body: { key: "ARCH" } } : c.url.startsWith("/content/123456") ? { status: 200, body: { id: "123456", title: "Solution designs", space: { key: "ARCH" } } } : { status: 404, body: {} });
    expect(await port.parent(ctx, "ARCH", "123456")).toEqual({ title: "Solution designs" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /space/ARCH", "GET /content/123456?expand=space"]);
    await expect(port.parent(ctx, "OPS", "123456")).rejects.toThrow("Confluence has no space OPS that afk's account can see.");
    await expect(port.parent(ctx, "ARCH", "77")).rejects.toThrow("There is no page 77 afk's account can see in ARCH.");
    answer = (c) => (c.url === "/space/ARCH" ? { status: 200, body: {} } : { status: 200, body: { id: "77", title: "Runbooks", space: { key: "OPS" } } });
    await expect(port.parent(ctx, "ARCH", "77")).rejects.toThrow("Page 77 is in space OPS, not ARCH.");
    await expect(port.parent(ctx, "ARCH", "../77")).rejects.toThrow("../77 is not a Confluence page's id.");
  });

  it("reads a page's version, and who made it and when", async () => {
    answer = () => ({ status: 200, body: PAGE });
    expect(await port.page(ctx, "90001")).toEqual({ version: 3, space: "ARCH", by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", url: `https://${SITE}/wiki/spaces/ARCH/pages/90001` });
    expect(calls[0].url).toBe("/content/90001?expand=space,version");
    answer = () => ({ status: 404, body: {} });
    expect(await port.page(ctx, "90001")).toBeNull();
  });

  it("makes a page under its parent, and writes it at the version it names, in storage format", async () => {
    answer = () => ({ status: 200, body: { ...PAGE, version: { number: 1 } } });
    expect(await port.create(ctx, { space: "ARCH", parent: "123456", title: "HLD", body: "<p>x</p>" })).toEqual({ id: "90001", version: 1, url: `https://${SITE}/wiki/spaces/ARCH/pages/90001` });
    expect(calls[0]).toMatchObject({ method: "POST", url: "/content", json: { type: "page", title: "HLD", space: { key: "ARCH" }, ancestors: [{ id: "123456" }], body: { storage: { value: "<p>x</p>", representation: "storage" } } } });
    answer = () => ({ status: 200, body: { ...PAGE, version: { number: 4 } } });
    expect(await port.update(ctx, { id: "90001", space: "ARCH", parent: "123456", title: "HLD", body: "<p>y</p>", version: 4 })).toMatchObject({ version: 4 });
    expect(calls[1]).toMatchObject({ method: "PUT", url: "/content/90001", json: { id: "90001", version: { number: 4 }, ancestors: [{ id: "123456" }] } });
  });

  it("sends a file as a form, with the header that lets a call without a browser through", async () => {
    answer = () => ({ status: 200, body: { results: [] } });
    await port.attach(ctx, "90001", { name: "abc.png", bytes: new Uint8Array([0x89, 0x50]) });
    const [call] = calls;
    expect({ method: call.method, url: call.url, token: call.headers["x-atlassian-token"], type: call.headers["content-type"] }).toEqual({ method: "PUT", url: "/content/90001/child/attachment", token: "no-check", type: undefined });
    const file = call.form!.get("file") as File;
    expect({ name: file.name, type: file.type, size: file.size }).toEqual({ name: "abc.png", type: "image/png", size: 2 });
  });

  it("gives Confluence's own refusal in its words", async () => {
    answer = () => ({ status: 400, body: { statusCode: 400, message: "A page with this title already exists: A page already exists with the same TITLE in this space" } });
    await expect(port.create(ctx, { space: "ARCH", parent: "123456", title: "HLD", body: "" })).rejects.toThrow(/Making the page HLD in ARCH: Confluence said 400 .*A page with this title already exists/);
    answer = () => ({ status: 403, body: { message: "You don't have permission to add attachments" } });
    await expect(port.attach(ctx, "90001", { name: "abc.png", bytes: new Uint8Array(1) })).rejects.toThrow(/Confluence said 403 .*permission to add attachments/);
  });
});

describe("reading a published page's body back (AFK-14492)", () => {
  it("reads the page's storage, gives null where the page is gone, and refuses an id that isn't one", async () => {
    answer = (c) => (c.url === "/content/90001?expand=body.storage" ? { status: 200, body: { ...PAGE, body: { storage: { value: "<p>Edited.</p>" } } } } : { status: 404, body: {} });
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
