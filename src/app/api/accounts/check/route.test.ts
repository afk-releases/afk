import { describe, expect, it } from "vitest";
import type { CheckReport } from "@/lib/account-check";
import { KIRO_STANDIN_KEY } from "@/lib/kiro-stub";

const { GET, POST } = await import("./route");

/* AFK-6738: Check on a Kiro account Add account hasn't stored yet asks Kiro's
   management API (its stand-in, under the suite) and takes no turn. */
async function check(apiKey: string, modelMap: Record<string, string> = {}) {
  const res = await POST(
    new Request("http://x/api/accounts/check", {
      method: "POST",
      body: JSON.stringify({ name: "Kiro draft", provider: "kiro", apiKey, providerSettings: { region: "eu-central-1" }, modelMap }),
    }),
  );
  return { status: res.status, text: await res.clone().text(), report: ((await res.json()) as { report: CheckReport }).report };
}

describe("POST /api/accounts/check for a Kiro account", () => {
  it("reads the seat: its Claude models only, each mapped row served or not, with its effort levels", async () => {
    // The suite's jobs run on `default` and Fable, and afk's own calls on Sonnet and Haiku (AFK-7009).
    const r = await check(KIRO_STANDIN_KEY, { "claude-fable-5-1": "claude-fable-5.1" });
    expect(r.status).toBe(200);
    expect(r.report.signedIn).toBe(true);
    expect(r.report.error).toBeNull();
    expect(r.report.catalogue?.map((m) => m.id)).toEqual(["claude-opus-5.5", "claude-sonnet-5.5", "claude-haiku-5.5", "claude-sonnet-4.5"]);
    // An alias the draft's map leaves out runs as the seat's newest of its family, which Add fills in.
    expect(r.report.suggested).toEqual({ default: "claude-sonnet-5.5", sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" });
    expect(r.report.rows.map((row) => row.model).sort()).toEqual(["claude-fable-5-1", "default", "haiku", "sonnet"]);
    expect(r.report.rows.find((row) => row.model === "default")).toMatchObject({ mapped: "claude-sonnet-5.5", served: true, efforts: ["low", "medium", "high", "xhigh", "max"] });
    // Kiro's naming gives Fable an ID the seat doesn't serve.
    expect(r.report.rows.find((row) => row.model === "claude-fable-5-1")).toMatchObject({ mapped: "claude-fable-5.1", served: false });
    expect(r.report.problems.join(" ")).toMatch(/isn't served claude-fable-5\.1/);
  });

  it("says Kiro refused a key it refuses, and never sends the key back", async () => {
    const key = ["ksk", "_", "notTheStandInKey", "0000000"].join("");
    const r = await check(key);
    expect(r.report.signedIn).toBe(false);
    expect(r.report.refused).toBe(true);
    expect(r.report.error).toBe("Kiro refused this key (Invalid token).");
    expect(r.text).not.toContain(key);
  });
});

/* AFK-7009: Add's table lists the classifiers' rows on Kiro too, since afk's own calls run on a Kiro account. */
describe("GET /api/accounts/check", () => {
  it("lists the classifiers' rows", async () => {
    const usedBy = ((await (await GET(new Request("http://x/api/accounts/check"))).json()) as { models: { usedBy: string[] }[] }).models.flatMap((m) => m.usedBy);
    expect(usedBy).toEqual(expect.arrayContaining(["todo kinds", "rest verdicts", "question routing"]));
  });
});

/* AFK-7878: a draft's sign-in can outlast a hub door's 15 s cut, so Add's Check asks to be answered at once, by an
   id it mints for the press, and reads the check back from GET; afk keeps how it ended, never the draft, and hands it
   over once. */
describe("POST /api/accounts/check with background", () => {
  const post = (body: Record<string, unknown>) =>
    POST(
      new Request("http://x/api/accounts/check", {
        method: "POST",
        body: JSON.stringify({ name: "Kiro draft", provider: "kiro", apiKey: KIRO_STANDIN_KEY, providerSettings: { region: "eu-central-1" }, modelMap: {}, ...body }),
      }),
    );
  const get = async (id: string) => {
    const res = await GET(new Request(`http://x/api/accounts/check?check=${id}`));
    return { status: res.status, check: ((await res.json()) as { check: { state: string; report?: CheckReport } | null }).check };
  };
  const ended = async (id: string) => {
    for (;;) {
      const r = await get(id);
      if (r.check?.state !== "checking") return r.check;
      await new Promise((ok) => setTimeout(ok, 5));
    }
  };

  it("answers 202 while the check runs on, and GET hands over how it ended once", async () => {
    const id = crypto.randomUUID();
    const res = await post({ background: true, checkId: id });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { check: { state: string } }).check.state).toBe("checking");
    const check = await ended(id);
    expect(check).toMatchObject({ state: "done", report: { signedIn: true } });
    expect(await get(id)).toEqual({ status: 200, check: null });
  });

  it("keeps no part of the draft while it runs: neither its key nor its name", async () => {
    const id = crypto.randomUUID();
    await post({ background: true, checkId: id, name: "Draft named for this test" });
    const kept = (globalThis as unknown as { __afkAccountChecks: Map<string, unknown> }).__afkAccountChecks;
    const held = JSON.stringify([...kept.entries()]);
    expect(held).not.toContain(KIRO_STANDIN_KEY);
    expect(held).not.toContain("Draft named for this test");
    await ended(id);
  });

  it("refuses a check id that isn't a UUID, on the POST and on GET", async () => {
    expect((await post({ background: true, checkId: "../a1" })).status).toBe(400);
    expect((await post({ background: true })).status).toBe(400);
    expect((await get("a1")).status).toBe(400);
  });

  it("reads null for an id nothing started", async () => {
    expect(await get(crypto.randomUUID())).toEqual({ status: 200, check: null });
  });
});
