import { describe, expect, it } from "vitest";
import { WARM_ROUTES, WARM_UP_HEADER, warmUpKey, warmUpVerdict } from "./warm-up-key";

const headers = (h: Record<string, string>) => new Headers(h);

describe("the warm-up key (AFK-4636)", () => {
  it("is 32 random bytes, made once per process", () => {
    expect(warmUpKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(warmUpKey()).toBe(warmUpKey());
  });

  it("says nothing of a request that carries none", () => {
    expect(warmUpVerdict({ method: "GET", path: "/", headers: headers({}) })).toEqual({ kind: "none" });
  });

  it("admits only a GET from loopback to a route it warms, with this process's key", () => {
    const key = warmUpKey();
    const at = (method: string, path: string, xff: string | null, given = key) =>
      warmUpVerdict({ method, path, headers: headers({ [WARM_UP_HEADER]: given, ...(xff ? { "x-forwarded-for": xff } : {}) }) }).kind;
    for (const path of WARM_ROUTES) expect(at("GET", path, "127.0.0.1")).toBe("warm-up");
    expect(at("GET", "/", "::1")).toBe("warm-up");
    expect(at("HEAD", "/", "127.0.0.1")).toBe("refused");
    expect(at("GET", "/api/status/clocks", "127.0.0.1")).toBe("refused");
    expect(at("GET", "/", "192.0.2.7")).toBe("refused");
    expect(at("GET", "/", null)).toBe("refused");
    expect(at("GET", "/", "127.0.0.1", key.slice(0, -1) + (key.endsWith("0") ? "1" : "0"))).toBe("refused");
    expect(at("GET", "/", "127.0.0.1", "")).toBe("refused");
  });
});
