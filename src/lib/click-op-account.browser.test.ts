import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stillsBrowsers } from "./design-render";
import { readAccountInPage } from "./click-op-end";
import type { AccountReading, ClickOpPlatform } from "./click-op-platforms";
import type { PageCdp } from "./screens";

/*
 * AFK-14884: the account afk's code reads from inside the page a driver's
 * tab holds, in a real headless Chrome, with the page left where it was:
 * each kind of reading on the page's own origin, the page on another origin,
 * and an account page that redirects, as a signed-out platform's does.
 * Skipped where no browser is installed, as in the lander's container.
 */

const browser = stillsBrowsers().find((p) => !p.includes("Google Chrome.app"));

/** The platform's pages, by path: a key shown once, and its account page as each kind of reading reads it, as an error, or as a redirect to `elsewhere`. */
function platformPages(elsewhere: string): Record<string, [number, Record<string, string>, string]> {
  const html = { "content-type": "text/html" };
  return {
    "/keys": [200, html, `<title>Keys</title><p id="key">fxbo_shown_once_0042</p>`],
    "/account": [200, html, `<title>Account</title><span data-stand-in-account>fixture-admin</span>`],
    "/profile": [200, html, `<head><meta name="user-login" content="fixture-admin"></head><body>Profile</body>`],
    "/api/user": [200, { "content-type": "application/json" }, JSON.stringify({ user: { username: "fixture-admin" } })],
    "/gone": [404, html, `<title>Not found</title><span data-stand-in-account>fixture-admin</span>`],
    "/signed-out": [302, { location: `${elsewhere}/sign-in` }, ""],
  };
}

/** A server of the platform's pages, every other path answering 404. */
function platformServer(elsewhere: () => string): Server {
  return createServer((req, res) => {
    const [status, headers, body] = platformPages(elsewhere())[req.url ?? ""] ?? [404, {}, ""];
    res.writeHead(status, headers).end(body);
  });
}

/** A CDP session on the page's own target, as `pageCdp` gives afk's code one. */
async function cdpOf(port: number): Promise<PageCdp> {
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; id: string; url: string; webSocketDebuggerUrl: string }[];
  const target = list.find((t) => t.type === "page")!;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let next = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message: string } };
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id)!;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result ?? {});
    }
  };
  return {
    page: { id: target.id, url: target.url, title: "" },
    call: <T,>(method: string, params: Record<string, unknown> = {}) =>
      new Promise<T>((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve: (v) => resolve(v as T), reject });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    close: () => ws.close(),
  };
}

describe.skipIf(!browser)("the account read from inside the page, in a real browser (AFK-14884)", () => {
  let profile: string;
  let context: BrowserContext;
  let page: Page;
  let port: number;
  let own: Server;
  let other: Server;
  const origin = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

  /** A platform whose account page is `url`, read as `read`. */
  const platform = (url: string, read: AccountReading) => ({ name: "Fixture", account: { url, read } }) as ClickOpPlatform;

  async function readOn(p: ClickOpPlatform) {
    const cdp = await cdpOf(port);
    try {
      return await readAccountInPage(cdp, p);
    } finally {
      cdp.close();
    }
  }

  beforeAll(async () => {
    other = platformServer(() => origin(own));
    own = platformServer(() => origin(other));
    await Promise.all([own, other].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r))));
    profile = mkdtempSync(path.join(os.tmpdir(), "afk-account-"));
    context = await chromium.launchPersistentContext(profile, { executablePath: browser!, headless: true, args: ["--no-sandbox", "--remote-debugging-port=0"] });
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`${origin(own)}/keys`);
    const active = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !existsSync(active); i++) await new Promise((r) => setTimeout(r, 100));
    port = Number(readFileSync(active, "utf8").split("\n")[0]);
  }, 30_000);

  afterAll(async () => {
    await context?.close();
    if (profile) rmSync(profile, { recursive: true, force: true });
    for (const s of [own, other]) s?.close();
  });

  it("reads each kind of reading on the page's own origin, the page and what it shows left as they were", async () => {
    const at = origin(own);
    expect(await readOn(platform(`${at}/account`, { kind: "text", selector: "[data-stand-in-account]" }))).toEqual({ account: "fixture-admin" });
    expect(await readOn(platform(`${at}/profile`, { kind: "meta", name: "user-login" }))).toEqual({ account: "fixture-admin" });
    expect(await readOn(platform(`${at}/api/user`, { kind: "json", path: ["user", "username"] }))).toEqual({ account: "fixture-admin" });
    expect(page.url()).toBe(`${at}/keys`);
    expect(await page.textContent("#key")).toBe("fxbo_shown_once_0042");
  });

  it("answers why it can't read where the account page is on another origin", async () => {
    const there = new URL(origin(own)).host;
    expect(await readOn(platform(`${origin(other)}/account`, { kind: "text", selector: "[data-stand-in-account]" }))).toEqual({
      unread: `the page is on ${there}, not ${new URL(origin(other)).host}`,
    });
    expect(page.url()).toBe(`${origin(own)}/keys`);
  });

  it("reads no account where the account page redirects, as a signed-out platform's does, or answers an error", async () => {
    expect(await readOn(platform(`${origin(own)}/signed-out`, { kind: "text", selector: "[data-stand-in-account]" }))).toEqual({ account: null });
    expect(await readOn(platform(`${origin(own)}/gone`, { kind: "text", selector: "[data-stand-in-account]" }))).toEqual({ account: null });
    expect(page.url()).toBe(`${origin(own)}/keys`);
  });
});
