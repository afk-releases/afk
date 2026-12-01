import { describe, expect, it } from "vitest";
import { responseOf } from "../ca-fetch";

describe("responseOf", () => {
  it("takes no body for a status that carries none, as OpenBao's 204 to revoke-self", async () => {
    // AFK-1427: new Response(body, { status: 204 }) throws, and thrown in a
    // stream's `end` it took afk's server down at its first cell session.
    for (const status of [204, 205, 304]) {
      const res = responseOf(status, Buffer.from(""));
      expect(res.status).toBe(status);
      expect(await res.text()).toBe("");
    }
  });

  it("keeps the body of any other reply", async () => {
    const res = responseOf(200, Buffer.from('{"auth":{"client_token":"t"}}'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ auth: { client_token: "t" } });
  });
});
