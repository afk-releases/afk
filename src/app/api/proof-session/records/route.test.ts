import { describe, expect, it, vi } from "vitest";

/**
 * AFK-13874: a proof's steps on staging's fixture board read back what
 * their own presses recorded, under their session's ref alone.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-proof-session-records-"));
});

const { recordProofSessionPress, recordSettingWrite, signInPerson } = await import("@/lib/store/bound/people");
const { PERSON_HEADER, STEPS_DRIVER } = await import("@/lib/sign-in");
const { PRESSED_BY_HEADER, PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } = await import("@/lib/proof-session");
const { deleteSetting, setSetting } = await import("@/lib/store/bound/settings");
const { SEED_STAMP_KEY } = await import("@/lib/hub-seed-keep");
const { GET } = await import("./route");

type Records = { ref: string; presses: { ref: string; path: string }[]; settingWrites: { what: string; value: { pressedBy?: string } }[] };

const read = (headers: Record<string, string>) => GET(new Request("http://afk.test/api/proof-session/records", { headers }));

/** Proof session, presses and writes under two refs, one a prefix of the other, and a person's write that names a ref in its value. */
async function fixture() {
  await setSetting(SEED_STAMP_KEY, "seeded");
  const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
  const ada = await signInPerson({ issuer: "https://idp.example", subject: "ada", name: "Ada" });
  for (const ref of ["AFK-1", "AFK-12"]) {
    await recordProofSessionPress({ ref, personId: proof.id, method: "put", path: `/api/pools?for=${ref}` });
    await recordSettingWrite({ person: proof, scope: "product:p1", what: "product.pool", value: { members: [], pressedBy: ref } });
  }
  await recordSettingWrite({ person: ada, scope: "product:p1", what: "product.pool", value: { members: [], pressedBy: "AFK-1" } });
  await recordSettingWrite({ person: ada, scope: "product:p1", what: "product.models", value: { model: "fixture" } });
  return { proof, ada, steps: (ref: string) => ({ [PERSON_HEADER]: `person:${proof.id}`, [PRESSED_BY_HEADER]: ref }) };
}

describe("GET /api/proof-session/records", () => {
  it("answers the steps their own presses and Proof session's writes under their ref, matched whole", async () => {
    const { steps } = await fixture();
    for (const ref of ["AFK-1", "AFK-12"]) {
      const res = await read(steps(ref));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Records;
      expect(body.ref).toBe(ref);
      expect(body.presses.map((p) => [p.ref, p.path])).toEqual([[ref, `/api/pools?for=${ref}`]]);
      // A person's write that names the ref in its value is never Proof session's.
      expect(body.settingWrites.map((w) => [w.what, w.value.pressedBy])).toEqual([["product.pool", ref]]);
    }
  });

  it("refuses steps without a ref, a person, a driver and a board without the fixture seed's stamp", async () => {
    const { ada, steps } = await fixture();
    const refused: Record<string, string>[] = [
      { [PERSON_HEADER]: `${STEPS_DRIVER}stg.afk.example.com` },
      { [PERSON_HEADER]: "driver:stg.afk.example.com" },
      { [PERSON_HEADER]: `person:${ada.id}` },
      // A person's header beside a ref, which only the proxy sets, is still no Proof session.
      { [PERSON_HEADER]: `person:${ada.id}`, [PRESSED_BY_HEADER]: "AFK-1" },
      {},
    ];
    for (const headers of refused) expect([headers, (await read(headers)).status]).toEqual([headers, 403]);
    await deleteSetting(SEED_STAMP_KEY);
    const res = await read(steps("AFK-1"));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, expect.stringContaining("fixture seed's stamp")]);
  });
});
