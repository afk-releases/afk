import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDesignRequest, SHARE_PAGE_CSP, type DesignOriginStore } from "./design-origin";
import { reviewFences } from "./artefact-review";
import type { ArtefactShare } from "./domain/artefact-reviews";
import type { DocVersion } from "./domain/documents";

/**
 * An artefact's review page on the design origin (AFK-14486, the Security
 * standard's *Routes*): with no sign-in, `no-store`, `noindex` and the design
 * share page's CSP; the version on white paper with its stored diagrams and
 * their alt text, and nothing of afk's (no source, no ref, no person's
 * name); a stored PNG only there, as `image/png` with `nosniff` and never
 * cached; and a revoked or expired link's page in words of its own.
 */

const docId = "7d1c2e3f-1111-4222-8333-444455556666";
const DIAGRAM = "flowchart LR\n  accTitle: How an order flows\n  a --> b";
const CONTENT = `# Context\n\nCustomers hear about their orders.\n\n\`\`\`mermaid\n${DIAGRAM}\n\`\`\`\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>\n`;
const hash = reviewFences(CONTENT)[0].hash;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const version: DocVersion = {
  documentId: docId,
  version: 4,
  kind: "edit",
  title: "High-level design: order notifications",
  description: "How customers hear about their orders.",
  folder: "",
  added: 0,
  removed: 0,
  writerSessionId: "sess-of-AFK-1234",
  personId: "p-writer",
  personName: "Riley Writer",
  productId: "prod-1",
  clientId: null,
  todoId: null,
  sessionId: null,
  roleJob: null,
  record: false,
  plan: false,
  artefact: true,
  at: "2026-12-18T09:40:00.000Z",
  content: CONTENT,
};

const share = (over: Partial<ArtefactShare> = {}): ArtefactShare => ({
  id: "s-1",
  token: "t".repeat(43),
  documentId: docId,
  version: 4,
  purpose: "link",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  revokedAt: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  createdBy: { id: "p-sender", name: "Sam Sender" },
  revokedBy: null,
  ...over,
});

const shares = new Map<string, ArtefactShare>([
  ["t".repeat(43), share()],
  ["r".repeat(43), share({ id: "s-2", token: "r".repeat(43), revokedAt: new Date().toISOString() })],
  ["e".repeat(43), share({ id: "s-3", token: "e".repeat(43), expiresAt: new Date(Date.now() - 1).toISOString() })],
  ["n".repeat(43), share({ id: "s-4", token: "n".repeat(43), version: 5 })],
  ["m".repeat(43), share({ id: "s-5", token: "m".repeat(43), version: 6 })],
]);

const store: DesignOriginStore = {
  getDesignVersion: async () => null,
  getDesignFile: async () => null,
  getDesignShare: async () => null,
  hasDesignPdf: async () => false,
  getDesignPdf: async () => null,
  getArtefactShare: async ({ token }) => shares.get(token) ?? null,
  // Version 6 was written while the document was no artefact.
  getDocVersion: async (_id, v) => (v === 4 ? version : v === 6 ? { ...version, version: 6, artefact: false } : null),
  artefactDiagramHashes: async () => [hash],
  getArtefactDiagram: async (_id, v, h) => (v === 4 && h === hash ? PNG : null),
};

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => void handleDesignRequest(req, res, store));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((ok) => server.close(ok));
});

const get = (path: string) => fetch(base + path, { redirect: "manual" });

describe("an artefact's review page (AFK-14486)", () => {
  it("serves the version with no sign-in, no-store, noindex and the share page's CSP", async () => {
    const res = await get(`/r/${"t".repeat(43)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SHARE_PAGE_CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("set-cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain("<h1>High-level design: order notifications</h1>");
    expect(html).toContain("Version 4 · For review · 18 Dec 2026");
    expect(html).toContain("Print or save as PDF");
    expect(html).toContain('<script src="/review.js"></script>');
    // The stored diagram at this link's own path, with its alt text.
    expect(html).toContain(`<img src="/r/${"t".repeat(43)}/d/${hash}.png" alt="How an order flows">`);
    expect(html).toContain("<table><tbody><tr><th>A</th>");
  });

  it("shows no source, no ref, no person's name and no markup a writer put in", async () => {
    const html = await (await get(`/r/${"t".repeat(43)}`)).text();
    for (const absent of ["Riley Writer", "Sam Sender", "AFK-1234", "sess-of", docId, "prod-1", "<script>alert"]) expect(html).not.toContain(absent);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Its one script is the origin's own file.
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it("serves a stored diagram as image/png with nosniff, never cached, and nothing else", async () => {
    const res = await get(`/r/${"t".repeat(43)}/d/${hash}.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
    expect((await get(`/r/${"t".repeat(43)}/d/${"f".repeat(64)}.png`)).status).toBe(404);
    expect((await get(`/r/${"t".repeat(43)}/d/..%2F..%2Fx.png`)).status).toBe(404);
  });

  it("answers a revoked or expired link, its page and its diagrams alike, with a closed link's words of its own", async () => {
    for (const t of ["r", "e"]) {
      for (const path of [`/r/${t.repeat(43)}`, `/r/${t.repeat(43)}/d/${hash}.png`]) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 410]);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
        const html = await res.text();
        expect(html).toContain("This review link has been revoked or has expired.");
        expect(html).not.toContain("This link has been revoked or has expired.");
      }
    }
    expect((await get(`/r/${"x".repeat(43)}`)).status).toBe(410);
  });

  it("answers a link whose version the artefact no longer has, or that was no artefact's, as closed", async () => {
    expect((await get(`/r/${"n".repeat(43)}`)).status).toBe(410);
    expect((await get(`/r/${"m".repeat(43)}`)).status).toBe(410);
  });

  it("serves its stylesheet and its script, which prints on ?print", async () => {
    const css = await get("/review.css");
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toContain("@media print");
    const js = await (await get("/review.js")).text();
    expect(js).toContain("window.print()");
    expect(js).toContain("has('print')");
  });
});
