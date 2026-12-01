import { describe, expect, it } from "vitest";
import type { HarnessSession } from "./domain/sessions";
import { isPushRequest, pushGrant, sessionPushScope } from "./push-scope";
import { hashToken } from "./sign-in";

describe("sessionPushScope", () => {
  const todo = { ref: "AFK-650", productId: "p1" };
  it("names a todo's session by the todo's ref, in the todo's product", async () => {
    expect(await sessionPushScope({ id: "s1", altitude: "todo", attachId: "t1", ref: null }, async () => todo)).toEqual({
      productId: "p1",
      ref: "AFK-650",
    });
  });
  it("names a product session by its own ref, or its id", async () => {
    expect(await sessionPushScope({ id: "s2", altitude: "product", attachId: "p1", ref: "AFK-630" }, async () => null)).toEqual({
      productId: "p1",
      ref: "AFK-630",
    });
    expect((await sessionPushScope({ id: "s3", altitude: "product", attachId: "p1", ref: null }, async () => null))?.ref).toBe("s3");
  });
  it("gives a client session nowhere to push", async () => {
    expect(await sessionPushScope({ id: "s4", altitude: "client", attachId: "c1", ref: "OWN-1" }, async () => null)).toBeNull();
  });
  it("gives a Verify nowhere to push, and any other product job its ref", async () => {
    expect(await sessionPushScope({ id: "s5", altitude: "product", attachId: "p1", ref: "AFK-1746", job: "verify" }, async () => null)).toBeNull();
    expect((await sessionPushScope({ id: "s6", altitude: "product", attachId: "p1", ref: "AFK-630", job: "explore" }, async () => null))?.ref).toBe("AFK-630");
  });
});

describe("isPushRequest", () => {
  it("is receive-pack and the refs advertisement that starts one, and nothing else", () => {
    expect(isPushRequest("git-receive-pack", new URLSearchParams())).toBe(true);
    expect(isPushRequest("info/refs", new URLSearchParams("service=git-receive-pack"))).toBe(true);
    expect(isPushRequest("info/refs", new URLSearchParams("service=git-upload-pack"))).toBe(false);
    expect(isPushRequest("git-upload-pack", new URLSearchParams("service=git-receive-pack"))).toBe(false);
  });
});

describe("pushGrant (AFK-2257)", () => {
  const sessions: Record<string, Pick<HarnessSession, "id" | "altitude" | "attachId" | "ref" | "job">> = {
    do: { id: "s-do", altitude: "todo", attachId: "t1", ref: null, job: "do" },
    verify: { id: "s-verify", altitude: "product", attachId: "p1", ref: "AFK-1746", job: "verify" },
  };
  const store = {
    sessionWithRunnerToken: async (h: string) =>
      h === hashToken("do-token") ? "do" : h === hashToken("verify-token") ? "verify" : null,
    getSession: async (id: string) => (sessions[id] ?? null) as HarnessSession | null,
    getTodo: async (id: string) => (id === "t1" ? { ref: "AFK-650", productId: "p1" } : null),
  };
  const repo = { productId: "p1", name: "afk/afk", managed: true };

  it("grants a live session's token its own namespace, from the store", async () => {
    expect(await pushGrant("Bearer do-token", repo, store)).toEqual({
      grant: { prefix: "refs/heads/s/AFK-650/", user: "session:s-do" },
    });
  });
  it("refuses no token, and a token that is no live session's", async () => {
    for (const auth of [null, "", "Basic x", "Bearer nobody"]) {
      expect(await pushGrant(auth, repo, store), String(auth)).toEqual({ refusal: expect.stringMatching(/only with a live session's token/) });
    }
  });
  it("refuses a push into another product's repo", async () => {
    expect(await pushGrant("Bearer do-token", { productId: "p2", name: "other/web", managed: true }, store)).toEqual({
      refusal: expect.stringMatching(/own product, and other\/web is not one/),
    });
  });
  it("gives a Verify no namespace (AFK-1746)", async () => {
    expect("refusal" in (await pushGrant("Bearer verify-token", repo, store))).toBe(true);
  });
  it("refuses every push into an unmanaged product's mirror, its own sessions' included (AFK-2651)", async () => {
    const mirror = { productId: "p1", name: "payments/api", managed: false };
    for (const auth of ["Bearer do-token", null, "Bearer nobody"]) {
      expect(await pushGrant(auth, mirror, store), String(auth)).toEqual({
        refusal: expect.stringMatching(/payments\/api is a read-only mirror .* never pushes into it, in any namespace, s\/<ref>\/ included/),
      });
    }
  });
});
