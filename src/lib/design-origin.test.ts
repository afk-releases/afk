import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import ts from "typescript";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { boardOriginsFor, designOriginFor, mintDesignToken, readDesignToken } from "./design-links";
import { designPort, handleDesignRequest, SHARE_PAGE_CSP, startDesignOrigin, STILL_PAGE_CSP, type DesignOriginStore } from "./design-origin";
import { log } from "./log";
import { cleanPath, hashOf, parseManifest, type DesignShare, type Manifest } from "./designs";

/**
 * The design origin's rules (AFK-845), each as the plan's *Serving* section
 * has it, without a browser: what it sends, and what it refuses.
 * `design-origin.browser.test.ts` is the same origin against a hostile page.
 */

const designId = "3a0c1e2f-1111-4222-8333-444455556666";
const manifest: Manifest = {
  title: "T",
  boards: [{ file: "a.html", title: "A", frame: "desk", w: 100, h: 100 }],
  notes: [{ text: "general <b>" }, { board: "a.html", text: "on a" }],
};
const files: Record<string, { type: string; body: string }> = {
  "a.html": { type: "text/html; charset=utf-8", body: "<p>a</p>" },
  "img/x.svg": { type: "image/svg+xml", body: "<svg/>" },
};
const share: DesignShare = {
  id: "5e7d2a40-0000-4000-8000-000000000002",
  token: "s".repeat(32),
  designId,
  version: 1,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  revokedAt: null,
  createdAt: new Date().toISOString(),
  createdBy: null,
  revokedBy: null,
};
const store: DesignOriginStore = {
  getDesignVersion: async () => ({ designId, version: 1, manifest, note: "", sessionId: null, createdAt: "", files: [] }),
  getDesignFile: async (_id, version, file) => {
    const f = version === 1 ? files[file] : undefined;
    return f ? { hash: hashOf(Buffer.from(f.body)), mediaType: f.type, size: f.body.length, bytes: Buffer.from(f.body) } : null;
  },
  getDesignShare: async (by) => ("id" in by ? (by.id === share.id ? share : null) : by.token === share.token ? share : null),
  hasDesignPdf: async () => pdf !== null,
  getDesignPdf: async () => pdf,
  getArtefactShare: async () => null,
  getDocVersion: async () => null,
  artefactDiagramHashes: async () => [],
  getArtefactDiagram: async () => null,
};
let pdf: Buffer | null = null;

let server: Server;
let base = "";
beforeAll(async () => {
  process.env.AFK_BOARD_ORIGIN = "http://127.0.0.1:2350";
  server = createServer((req, res) => void handleDesignRequest(req, res, store));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  delete process.env.AFK_BOARD_ORIGIN;
  await new Promise((ok) => server.close(ok));
});

const token = (over: Partial<{ version: number; expires: number; shareId: string }> = {}) =>
  mintDesignToken({ designId, version: 1, expires: Date.now() + 60_000, ...over });

const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers, redirect: "manual" });

describe("design tokens", () => {
  it("reads back what it signed, and nothing tampered with or expired", () => {
    const t = token({ shareId: share.id });
    expect(readDesignToken(t)).toMatchObject({ designId, version: 1, shareId: share.id });
    expect(readDesignToken(t.replace(`${designId}.1.`, `${designId}.2.`))).toBeNull();
    expect(readDesignToken(token({ expires: Date.now() - 1 }))).toBeNull();
    expect(readDesignToken("not.a.token")).toBeNull();
  });
});

describe("the design origin", () => {
  it("serves a board into a frame with every header the plan names, and no cookie", async () => {
    const res = await get(`/d/${token()}/a.html`, { "sec-fetch-dest": "iframe" });
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy")!;
    for (const rule of [
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-src 'none'",
      "worker-src blob:",
      "sandbox allow-scripts",
      "frame-ancestors http://127.0.0.1:2350",
    ]) {
      expect(csp).toContain(rule);
    }
    // Its own files by name as well as 'self', which Safari matches against
    // the sandboxed frame's opaque origin (AFK-971).
    for (const directive of ["style-src", "font-src", "img-src", "media-src"]) {
      expect(csp).toContain(`${directive} 'self' ${base} `);
    }
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("permissions-policy")).toContain("camera=()");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("etag")).toBe(`"${hashOf(Buffer.from("<p>a</p>"))}"`);
    expect(await res.text()).toBe("<p>a</p>");
  });

  it("sends a board opened on its own to its design's page on the board", async () => {
    const res = await get(`/d/${token()}/a.html`, { "sec-fetch-dest": "document" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`http://127.0.0.1:2350/designs/${designId}?v=1`);
    // So does an expired link: the page mints a fresh one.
    const stale = await get(`/d/${token({ expires: Date.now() - 1 })}/a.html`, { "sec-fetch-dest": "document" });
    expect(stale.headers.get("location")).toBe(`http://127.0.0.1:2350/designs/${designId}`);
  });

  it("refuses a forged or expired token, a path out of the version, and anything but a read", async () => {
    expect((await get(`/d/${token()}x/a.html`, { "sec-fetch-dest": "iframe" })).status).toBe(404);
    expect((await get(`/d/${token({ expires: Date.now() - 1 })}/a.html`)).status).toBe(404);
    expect((await get(`/d/${token()}/..%2F..%2Fetc/passwd`)).status).toBe(404);
    expect((await get(`/d/${token({ version: 2 })}/a.html`)).status).toBe(404);
    expect((await fetch(`${base}/d/${token()}/a.html`, { method: "POST" })).status).toBe(405);
  });

  it("lets a sandboxed board's images and fonts through, and serves afk's Geist", async () => {
    const img = await get(`/d/${token()}/img/x.svg`, { "sec-fetch-dest": "image" });
    expect(img.status).toBe(200);
    expect(img.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    const css = await get("/fonts/geist.css");
    expect(await css.text()).toContain('font-family:"Geist Mono"');
    const font = await get("/fonts/Geist.woff2");
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves the share page with its own CSP, framing boards with a share token, and stops at a revoke", async () => {
    const page = await get(`/s/${share.token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(SHARE_PAGE_CSP);
    const html = await page.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain("general &lt;b&gt;");
    expect(html).not.toMatch(/<script>/);
    const frame = /src="(\/d\/[^"]+)"/.exec(html)![1];
    expect((await get(frame, { "sec-fetch-dest": "iframe" })).status).toBe(200);

    share.revokedAt = new Date().toISOString();
    try {
      expect((await get(`/s/${share.token}`)).status).toBe(410);
      expect((await get(frame, { "sec-fetch-dest": "iframe" })).status).toBe(404);
    } finally {
      share.revokedAt = null;
    }
    expect((await get(`/s/${"n".repeat(32)}`)).status).toBe(410);
  });

  it("offers a share's PDF only where the version has one, as a download, and closes it with the share (AFK-973)", async () => {
    expect(await (await get(`/s/${share.token}`)).text()).not.toContain("Download PDF");
    expect((await get(`/s/${share.token}/pdf`)).status).toBe(404);
    pdf = Buffer.from("%PDF-1.7 shared");
    try {
      const html = await (await get(`/s/${share.token}`)).text();
      expect(html).toContain(`<a class="pdf" href="/s/${share.token}/pdf" download>Download PDF</a>`);
      const res = await get(`/s/${share.token}/pdf`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("content-disposition")).toBe('attachment; filename="T v1.pdf"');
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("%PDF-1.7 shared");
      share.revokedAt = new Date().toISOString();
      try {
        const closed = await get(`/s/${share.token}/pdf`);
        expect(closed.status).toBe(410);
        expect(await closed.text()).toContain("This link has been revoked or has expired.");
      } finally {
        share.revokedAt = null;
      }
      share.expiresAt = new Date(Date.now() - 1).toISOString();
      try {
        expect((await get(`/s/${share.token}/pdf`)).status).toBe(410);
      } finally {
        share.expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      }
      expect((await get(`/s/${"n".repeat(32)}/pdf`)).status).toBe(410);
    } finally {
      pdf = null;
    }
  });
});

describe("the two origins", () => {
  it("serves the still page: one board, framed from here, with no script, for a viewer's token only", async () => {
    const res = await get(`/still/${token()}/a.html`, { "sec-fetch-dest": "document" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(STILL_PAGE_CSP);
    expect(STILL_PAGE_CSP).not.toMatch(/script-src/);
    const html = await res.text();
    expect(html).toContain(`<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="/d/${token().split(".").slice(0, 2).join(".")}`);
    expect(html).not.toMatch(/<script/);
    // The board it frames names this origin among its ancestors.
    const board = await get(`/d/${token()}/a.html`, { "sec-fetch-dest": "iframe" });
    expect(board.headers.get("content-security-policy")).toContain(base);
    expect((await get(`/still/${token()}/nope.html`)).status).toBe(404);
    expect((await get(`/still/${token({ shareId: share.id })}/a.html`)).status).toBe(404);
    expect((await get(`/still/${token({ expires: Date.now() - 1 })}/a.html`)).status).toBe(404);
  });

  it("serves the print page: every board framed from here, with no script, for a viewer's token only (AFK-973)", async () => {
    const res = await get(`/print/${token()}`, { "sec-fetch-dest": "document" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(STILL_PAGE_CSP);
    const html = await res.text();
    expect(html).toContain(`<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="/d/${token().split(".").slice(0, 2).join(".")}`);
    expect(html).not.toMatch(/<script/);
    expect((await get(`/print/${token({ shareId: share.id })}`)).status).toBe(404);
    expect((await get(`/print/${token({ expires: Date.now() - 1 })}`)).status).toBe(404);
    expect((await get(`/print/nope`)).status).toBe(404);
  });

  it("puts designs on the tailnet's 8443 through Serve, and on the listener's port on loopback", () => {
    expect(designOriginFor({ host: "mac.example.ts.net", "x-forwarded-proto": "https" }, 2354)).toBe("https://mac.example.ts.net:8443");
    expect(designOriginFor({ host: "127.0.0.1:2350" }, 2354)).toBe("http://127.0.0.1:2354");
    expect(designOriginFor({ host: "127.0.0.1:2350" }, null)).toBeNull();
    const saved = process.env.AFK_BOARD_ORIGIN;
    delete process.env.AFK_BOARD_ORIGIN;
    try {
      expect(boardOriginsFor({ host: "mac.example.ts.net:8443", "tailscale-user-login": "me" }, 2350).home).toBe("https://mac.example.ts.net");
      expect(boardOriginsFor({ host: "127.0.0.1:2354" }, 2351).ancestors).toEqual(["http://127.0.0.1:2351", "http://localhost:2351"]);
    } finally {
      process.env.AFK_BOARD_ORIGIN = saved;
    }
  });

  it("pairs a hub's two names by place, so each board reaches designs at its own name and either may frame them (AFK-8628)", () => {
    const saved = { board: process.env.AFK_BOARD_ORIGIN, design: process.env.AFK_DESIGN_ORIGIN };
    process.env.AFK_BOARD_ORIGIN = "https://afk.localhost:9443,https://mac.example.ts.net";
    process.env.AFK_DESIGN_ORIGIN = "https://designs.afk.localhost:9443,https://mac.example.ts.net:8443";
    try {
      expect(designOriginFor({ host: "afk.localhost:9443" }, 2354)).toBe("https://designs.afk.localhost:9443");
      expect(designOriginFor({ host: "mac.example.ts.net", "x-forwarded-host": "mac.example.ts.net" }, 2354)).toBe("https://mac.example.ts.net:8443");
      expect(boardOriginsFor({ host: "designs.afk.localhost:9443" }, 2350)).toEqual({
        home: "https://afk.localhost:9443",
        ancestors: ["https://afk.localhost:9443", "https://mac.example.ts.net"],
      });
      expect(boardOriginsFor({ host: "mac.example.ts.net:8443", "x-forwarded-host": "mac.example.ts.net:8443" }, 2350).home).toBe("https://mac.example.ts.net");
      // A name in neither list gets the first pair.
      expect(designOriginFor({ host: "elsewhere.example" }, 2354)).toBe("https://designs.afk.localhost:9443");
    } finally {
      for (const [k, v] of [["AFK_BOARD_ORIGIN", saved.board], ["AFK_DESIGN_ORIGIN", saved.design]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("the manifest", () => {
  it("names boards by clean relative paths the folder holds", () => {
    expect(cleanPath("a/b.html")).toBe("a/b.html");
    expect(cleanPath("../a.html")).toBeNull();
    expect(cleanPath("/a.html")).toBeNull();
    expect(cleanPath(".git/x")).toBeNull();
    const ok = parseManifest(JSON.stringify({ title: "T", boards: [{ file: "a.html", frame: "phone", w: 390, h: 844 }] }), new Set(["a.html"]));
    expect(ok).toEqual({ manifest: { title: "T", boards: [{ file: "a.html", title: "a.html", frame: "phone", w: 390, h: 844 }], notes: [] } });
    expect(parseManifest("{", new Set())).toMatchObject({ error: expect.stringMatching(/not JSON/) });
    expect(parseManifest(JSON.stringify({ title: "T", boards: [{ file: "a.html", frame: "tablet", w: 1, h: 1 }] }), new Set(["a.html"]))).toMatchObject({
      error: expect.stringMatching(/desk, phone or page/),
    });
    const many = Array.from({ length: 65 }, (_, i) => ({ file: `${i}.html`, frame: "desk", w: 1, h: 1 }));
    expect(parseManifest(JSON.stringify({ title: "T", boards: many }), new Set(many.map((b) => b.file)))).toMatchObject({
      error: expect.stringMatching(/at most 64/),
    });
  });
});

describe("the listener's bind (AFK-8312)", () => {
  const g = globalThis as unknown as { __afkDesignListener?: { http: Server } };
  const fresh = async () => {
    const was = g.__afkDesignListener;
    delete g.__afkDesignListener;
    if (was) await new Promise((ok) => was.http.close(ok));
  };
  afterEach(async () => {
    delete process.env.AFK_DESIGN_PORT;
    vi.restoreAllMocks();
    await fresh();
  });

  it("settles once the listener is bound, so a takeover that awaits it leaves the port answering", async () => {
    await fresh();
    const bound = startDesignOrigin();
    expect(designPort()).toBeNull();
    await bound;
    expect(designPort()).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${designPort()}/no-such-path`);
    expect(res.status).toBe(404);
    // A second start returns the same bind, and binds nothing more.
    await startDesignOrigin();
  });

  it("settles too, logged and with no port, where the port is already held", async () => {
    await fresh();
    const holder = createServer();
    await new Promise<void>((ok) => holder.listen(0, "127.0.0.1", () => ok()));
    process.env.AFK_DESIGN_PORT = String((holder.address() as { port: number }).port);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    try {
      await startDesignOrigin();
      expect(designPort()).toBeNull();
      expect(errors).toHaveBeenCalledWith("design-origin", "the design origin failed", expect.objectContaining({ code: "EADDRINUSE" }));
    } finally {
      await new Promise((ok) => holder.close(ok));
    }
  });

  it("is bound by a leading server's takeover, and no longer started by its boot", () => {
    const file = path.join(import.meta.dirname, "../instrumentation.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const fn = (name: string) => source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name)!;
    const awaitedStarts = (node: ts.Node): { awaited: boolean }[] => {
      const found: { awaited: boolean }[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "startDesignOrigin") {
          found.push({ awaited: ts.isAwaitExpression(n.parent) });
        }
        ts.forEachChild(n, visit);
      };
      visit(node);
      return found;
    };
    expect(awaitedStarts(fn("takeOver"))).toEqual([{ awaited: true }]);
    expect(awaitedStarts(fn("boot"))).toEqual([]);
  });
});
