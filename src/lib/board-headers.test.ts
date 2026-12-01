import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWN_CSP, boardCsp, boardHeaders, newNonce } from "./board-headers";

const APP = path.join(import.meta.dirname, "..", "app");

/** Every route under src/app, as a path it answers (`[id]` → `x1`, `[...rest]` → `a/b`). */
function routes(): { path: string; source: string }[] {
  return (readdirSync(APP, { recursive: true }) as string[])
    .filter((f) => path.basename(f) === "route.ts")
    .map((f) => ({
      path: "/" + path.dirname(f).split(path.sep).filter((s) => !/^\(.*\)$/.test(s)).map((s) => (s.startsWith("[...") ? "a/b" : s.startsWith("[") ? "x1" : s)).join("/"),
      source: readFileSync(path.join(APP, f), "utf8"),
    }));
}

describe("which routes keep a CSP of their own (AFK-1154)", () => {
  it("is exactly the routes that send storedFileHeaders", () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(50);
    for (const r of all) expect([r.path, OWN_CSP.test(r.path)]).toEqual([r.path, r.source.includes("storedFileHeaders(")]);
  });

  it("gives every other path the board's CSP", () => {
    const csp = boardCsp("n0");
    expect(boardHeaders("/", csp)["content-security-policy"]).toBe(csp);
    expect(boardHeaders("/api/assets/x1/meta", csp)["content-security-policy"]).toBe(csp);
    expect(boardHeaders("/api/assets/x1", csp)["content-security-policy"]).toBeUndefined();
    expect(boardHeaders("/api/assets/x1", csp)["x-frame-options"]).toBe("DENY");
  });
});

describe("script runs only by the response's nonce (AFK-1245)", () => {
  it("names the nonce, strict-dynamic and no host or inline allowance", () => {
    const scriptSrc = boardCsp("abc").split("; ").find((d) => d.startsWith("script-src "));
    expect(scriptSrc).toBe("script-src 'nonce-abc' 'strict-dynamic'");
    expect(boardCsp("abc")).toMatch(/frame-ancestors 'none'; object-src 'none'; base-uri 'none'$/);
  });

  it("makes a fresh 128-bit nonce each time", () => {
    const a = newNonce();
    expect(atob(a)).toHaveLength(16);
    expect(newNonce()).not.toBe(a);
  });
});
