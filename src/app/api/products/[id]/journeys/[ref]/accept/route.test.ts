import { describe, expect, it } from "vitest";
import { endRecording, markJourneysChanged, openRecordings, startRecording } from "@/lib/store/bound/journey-recordings";
import { completeJourneys } from "@/lib/store/bound/journey-runs";
import { acceptancesOf, addJourney } from "@/lib/store/bound/journeys";
import { createProduct } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";
import { POST as accept } from "./route";
import { POST as redirect } from "../redirect/route";

/**
 * Accept and Redirect on a changed journey (AFK-1862): each a person's press
 * alone, refused to a session's token, a driver and a machine, so no session
 * or tool writes an acceptance or a redirect.
 */

async function changed() {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const j = await addJourney({ productId: product.id, title: "A guest orders a coffee", roles: ["Guest"], why: "Most visits end in an order." });
  await completeJourneys(product.id, [j.ref]);
  await markJourneysChanged(product.id, "app", [{ ref: j.ref, reason: "it became complete" }]);
  const open = (await openRecordings()).find((r) => r.journeyId === j.id)!;
  await startRecording(open.id, "d".repeat(40));
  await endRecording(open.id, { state: "recorded", file: "clip.mp4", durationMs: 5_000, steps: [{ title: "Guest: orders a coffee", offsetMs: 0 }] });
  return { product, j, recording: open.id };
}

function req(who: string | null, body: unknown): Request {
  return new Request("http://afk.test/x", {
    method: "POST",
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    body: JSON.stringify(body),
  });
}

const params = (id: string, ref: string) => ({ params: Promise.resolve({ id, ref }) });

describe("Accept and Redirect on a journey are a person's press alone", () => {
  for (const who of ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null]) {
    it(`refuse ${who ?? "a call no proxy named"}, and write nothing`, async () => {
      const { product, j, recording } = await changed();
      const a = await accept(req(who, { recording }), params(product.id, j.ref));
      expect(a.status).toBe(403);
      expect((await a.json()).error).toMatch(/a person's press alone/);
      const r = await redirect(req(who, { recording, step: 1, words: "No." }), params(product.id, j.ref));
      expect(r.status).toBe(403);
      expect(await acceptancesOf([j.id])).toEqual([]);
    });
  }

  it("accepts for a person against the recording and its commit, and refuses a second press", async () => {
    const { product, j, recording } = await changed();
    const res = await accept(req("loopback", { recording }), params(product.id, j.ref));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ref: j.ref });
    const [a] = await acceptancesOf([j.id]);
    expect([a.version, a.recording]).toEqual(["d".repeat(40), recording]);
    expect((await accept(req("loopback", { recording }), params(product.id, j.ref))).status).toBe(409);
  });

  it("asks which recording was watched", async () => {
    const { product, j } = await changed();
    expect((await accept(req("loopback", {}), params(product.id, j.ref))).status).toBe(400);
    expect((await redirect(req("loopback", { step: 1, words: "x" }), params(product.id, j.ref))).status).toBe(400);
  });

  it("refuses a Redirect with no words before it reaches anyone", async () => {
    const { product, j, recording } = await changed();
    const res = await redirect(req("loopback", { recording, step: 1, words: " " }), params(product.id, j.ref));
    expect(res.status).toBe(400);
  });
});
