import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stillsBrowsers } from "./design-render";
import { readFrom, typeInto } from "./click-op-keys";
import { HIDDEN_MARK, inEveryPage, MASK_ON, MASK_OFF, peekAt } from "./playwright-inline";
import type { PageCdp } from "./screens";

/**
 * AFK-10225: a key read from a page and a credential typed into one by
 * afk's code over CDP, in a real headless Chrome that Playwright drives as
 * a driver's browser is driven: the element found by the ref Playwright's
 * own snapshot stamped on it, marked hidden, and from then on masked in a
 * still and its value read for the redacting proxy's scrub. Skipped where no
 * browser is installed, as in the lander's container.
 */

const browser = stillsBrowsers().find((p) => !p.includes("Google Chrome.app"));

const PAGE = `<title>Keys</title><h1>Keys</h1><pre aria-label="Private key">-----BEGIN KEY-----
Zml4dHVyZS1rZXktYm9keQ==
-----END KEY-----</pre><label>Deploy token <input id="t"></label><button>Save deploy token</button>`;

/** A CDP session on the page's own target, as `pageCdp` gives afk's code one. */
async function cdpOf(port: number): Promise<PageCdp> {
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; id: string; url: string; webSocketDebuggerUrl: string }[];
  const target = list.find((t) => t.type === "page" && t.url !== "about:blank") ?? list.find((t) => t.type === "page")!;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let next = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<{ method: string; fn: (p: Record<string, unknown>) => void }>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
    if (m.method) for (const l of listeners) if (l.method === m.method) l.fn(m.params ?? {});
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
    on: (method, fn) => {
      const l = { method, fn };
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    close: () => ws.close(),
  };
}

/** The ref Playwright's snapshot for a model gives the element with this role and name. */
function refOf(snapshot: string, role: string, name: string): string {
  const m = new RegExp(`- ${role} ${JSON.stringify(name).replace(/[[\]]/g, "\\$&")}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot);
  if (!m) throw new Error(`no ${role} ${name} in\n${snapshot}`);
  return m[1];
}

describe.skipIf(!browser)("keys from and into a page, in a real browser (AFK-10225)", () => {
  let profile: string;
  let context: BrowserContext;
  let page: Page;
  let port: number;
  let snapshot: string;

  beforeAll(async () => {
    profile = mkdtempSync(path.join(os.tmpdir(), "afk-keys-"));
    context = await chromium.launchPersistentContext(profile, { executablePath: browser!, headless: true, args: ["--no-sandbox", "--remote-debugging-port=0"] });
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`data:text/html,${encodeURIComponent(PAGE)}`);
    const active = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !existsSync(active); i++) await new Promise((r) => setTimeout(r, 100));
    port = Number(readFileSync(active, "utf8").split("\n")[0]);
    snapshot = await page.locator("body").ariaSnapshot({ mode: "ai" });
  }, 30_000);

  afterAll(async () => {
    await context?.close();
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  it("reads the element a snapshot ref names, marking it hidden", async () => {
    const cdp = await cdpOf(port);
    try {
      expect(await readFrom(cdp, { ref: refOf(snapshot, "generic", "Private key") })).toBe("-----BEGIN KEY-----\nZml4dHVyZS1rZXktYm9keQ==\n-----END KEY-----");
      expect(await readFrom(cdp, { ref: "e999" })).toBeNull();
      expect(await readFrom(cdp, { ref: "f1e2" })).toBeNull();
    } finally {
      cdp.close();
    }
    expect(await page.locator("pre").getAttribute(HIDDEN_MARK)).toBe("");
  });

  it("types a value into the field a ref names, as keystrokes the page hears, and refuses an element that is no field", async () => {
    const heard = page.evaluate(() => new Promise<string>((r) => document.getElementById("t")!.addEventListener("input", (e) => r((e.target as HTMLInputElement).value), { once: true })));
    const cdp = await cdpOf(port);
    try {
      expect(await typeInto(cdp, { ref: refOf(snapshot, "textbox", "Deploy token") }, "deploy-token-fixture-0042")).toEqual({ typed: true });
      expect(await typeInto(cdp, { ref: refOf(snapshot, "button", "Save deploy token") }, "x")).toEqual({ refused: "it is no field afk can type in" });
    } finally {
      cdp.close();
    }
    expect(await heard).toBe("deploy-token-fixture-0042");
    expect(await page.inputValue("#t")).toBe("deploy-token-fixture-0042");
    expect(await page.locator("#t").getAttribute(HIDDEN_MARK)).toBe("");
  });

  it("finds an element by its role and accessible name, where exactly one has both", async () => {
    await page.evaluate(() => document.querySelector("pre")!.removeAttribute("data-afk-hidden"));
    const cdp = await cdpOf(port);
    try {
      expect(await readFrom(cdp, { role: "generic", name: "Private key" })).toContain("Zml4dHVyZS1rZXktYm9keQ==");
      expect(await readFrom(cdp, { role: "textbox", name: "Private key" })).toBeNull();
      expect(await readFrom(cdp, { role: "button", name: "Nowhere" })).toBeNull();
    } finally {
      cdp.close();
    }
    expect(await page.locator("pre").getAttribute(HIDDEN_MARK)).toBe("");
  });

  it("gives the redacting proxy both hidden values, and masks both under a still", async () => {
    const values = await peekAt(port).hiddenValues();
    expect(values.sort()).toEqual(["-----BEGIN KEY-----\nZml4dHVyZS1rZXktYm9keQ==\n-----END KEY-----", "deploy-token-fixture-0042"]);
    await inEveryPage(port, MASK_ON);
    const colours = await page.evaluate(() => ["pre", "#t"].map((s) => getComputedStyle(document.querySelector(s)!).color));
    expect(colours).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
    await inEveryPage(port, MASK_OFF);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("pre")!).color)).not.toBe("rgba(0, 0, 0, 0)");
  });
});
