import { describe, expect, it } from "vitest";
import { headedUserAgent } from "@/lib/screens";
import { PAGE_WAIT_BODY_MAX } from "@/lib/domain/page-waits";
import { recordPageWaits } from "@/lib/store/bound/page-waits";
import { GET, POST } from "./route";

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
const HEADLESS = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36";

const post = (body: unknown, userAgent: string | null = PERSON, raw?: string) =>
  POST(
    new Request("http://x/api/page-waits", {
      method: "POST",
      headers: { "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
      body: raw ?? JSON.stringify(body),
    }),
  );

/** A window of its own for each case, since the files of a run share a store: an hour that no other case writes in, read back by GET. */
const windowAt = (hour: number) => {
  const from = new Date(Date.now() - (hour + 1) * 3_600_000);
  return { from: from.toISOString(), to: new Date(from.getTime() + 3_600_000).toISOString() };
};

const figures = async (w: { from: string; to: string }) => {
  const res = await GET(new Request(`http://x/api/page-waits?from=${encodeURIComponent(w.from)}&to=${encodeURIComponent(w.to)}`));
  expect(res.status).toBe(200);
  return ((await res.json()) as { waits: unknown[] }).waits;
};

/** POST and GET /api/page-waits: people's waits kept, software's and malformed ones not (AFK-14906). */
describe("/api/page-waits", () => {
  it("keeps a person's report and answers p50, p95 and count by day, measure, engine and band", async () => {
    const report = { engine: "blink", viewport: "desktop", waits: [{ measure: "key", band: "500-2000", ms: [10, 20, 30, 40, 50] }, { measure: "open", band: "500-2000", ms: [800] }] };
    expect((await post(report)).status).toBe(204);
    // What the route kept, now, read back in a window around now.
    const now = { from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const waits = (await figures(now)) as { measure: string; engine: string; band: string; count: number; p50: number; p95: number; day: string }[];
    const key = waits.find((w) => w.measure === "key" && w.engine === "blink" && w.band === "500-2000");
    expect(key).toMatchObject({ count: 5, p50: 30, p95: 48, day: new Date().toISOString().slice(0, 10) });
    expect(waits.find((w) => w.measure === "open" && w.engine === "blink" && w.band === "500-2000")).toMatchObject({ count: 1, p50: 800, p95: 800 });
  });

  it("groups by UTC day and keeps a window's edges, from in and to out", async () => {
    const w = windowAt(30 * 24);
    await recordPageWaits({ engine: "gecko", viewport: "phone", waits: [{ measure: "key", band: "over-2000", ms: [5, 7] }] }, w.from);
    await recordPageWaits({ engine: "gecko", viewport: "phone", waits: [{ measure: "key", band: "over-2000", ms: [99] }] }, w.to);
    const [only, ...rest] = (await figures(w)) as { p95: number }[];
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ day: w.from.slice(0, 10), measure: "key", engine: "gecko", band: "over-2000", count: 2, p50: 6 });
    expect(only.p95).toBeCloseTo(6.9, 9);
  });

  it("answers a report from software as any other, and keeps none of it", async () => {
    for (const ua of [headedUserAgent(155), HEADLESS, "curl/8.7.1", null]) {
      expect((await post({ engine: "webkit", viewport: "phone", waits: [{ measure: "key", band: "under-500", ms: [7] }] }, ua)).status).toBe(204);
    }
    const after = (await figures({ from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() })) as { engine: string; band: string }[];
    expect(after.filter((w) => w.engine === "webkit" && w.band === "under-500")).toEqual([]);
  });

  it("refuses a malformed report with 400, saying what is wrong", async () => {
    const res = await post({ engine: "webkit", viewport: "phone", waits: [{ measure: "key", band: "under-500", ms: [-3] }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "each wait is a number of milliseconds from 0 to 60000" });
    const notJson = await post(null, PERSON, "{not json");
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: "a JSON body is required" });
    expect((await post({ engine: "webkit" })).status).toBe(400);
  });

  it("refuses a body past 16 KB with 413, before parsing it", async () => {
    expect((await post(null, PERSON, `{"pad":"${"x".repeat(PAGE_WAIT_BODY_MAX)}"}`)).status).toBe(413);
    expect((await post(null, PERSON, "x".repeat(PAGE_WAIT_BODY_MAX + 1))).status).toBe(413);
  });

  it("reads the 7 days before `to`, or before now, where `from` is left out (AFK-14930)", async () => {
    const DAY = 24 * 3_600_000;
    // webkit, open and over-2000: a mix no other case writes, so only these rows show in it.
    const mine = (waits: unknown[]) =>
      (waits as { day: string; measure: string; engine: string; band: string }[])
        .filter((w) => w.engine === "webkit" && w.measure === "open" && w.band === "over-2000")
        .map((w) => w.day);
    const stamp = async (end: number) => {
      const [inside, outside] = [new Date(end - 6 * DAY).toISOString(), new Date(end - 8 * DAY).toISOString()];
      for (const at of [inside, outside]) await recordPageWaits({ engine: "webkit", viewport: "desktop", waits: [{ measure: "open", band: "over-2000", ms: [900] }] }, at);
      return { inside: inside.slice(0, 10), outside: outside.slice(0, 10) };
    };

    const now = await stamp(Date.now());
    const unbounded = await GET(new Request("http://x/api/page-waits"));
    expect(unbounded.status).toBe(200);
    const days = mine(((await unbounded.json()) as { waits: unknown[] }).waits);
    expect(days).toContain(now.inside);
    expect(days).not.toContain(now.outside);

    const to = new Date(Date.now() - 20 * DAY).toISOString();
    const before = await stamp(Date.parse(to));
    const toOnly = await GET(new Request(`http://x/api/page-waits?to=${encodeURIComponent(to)}`));
    expect(toOnly.status).toBe(200);
    expect(mine(((await toOnly.json()) as { waits: unknown[] }).waits)).toEqual([before.inside]);
  });

  it("refuses a window that isn't an instant", async () => {
    const res = await GET(new Request("http://x/api/page-waits?from=yesterday"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "from is an ISO instant" });
  });
});
