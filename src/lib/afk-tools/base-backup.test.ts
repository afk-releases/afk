import { describe, expect, it } from "vitest";
import type { Ran } from "../delivery/exec";
import { afkProblem, describeAfk } from "./index";
import { takeBase, takenBackup, takenName } from "./base-backup";

// take-base-backup (AFK-12382) against a stand-in for the taker's kubectl:
// what it reads, what it makes, and when it makes nothing.

const NOW = new Date("2026-11-30T10:47:28Z");
const ran = (ok: boolean, out: string): Ran => ({ ok, code: ok ? 0 : 1, out, stdout: ok ? out : "" });

const listed = (...items: { name: string; cluster?: string; phase?: string; startedAt?: string }[]) =>
  JSON.stringify({
    items: items.map((b) => ({
      metadata: { name: b.name, creationTimestamp: "2026-11-30T10:27:19Z" },
      spec: { cluster: { name: b.cluster ?? "afk-pg" } },
      status: b.phase === undefined ? {} : { phase: b.phase, ...(b.startedAt ? { startedAt: b.startedAt } : {}) },
    })),
  });

/** A kubectl that answers the list with `list` and the create with `create`, keeping what each call was given. */
function kube(list: Ran, create: Ran = ran(true, "backup.postgresql.cnpg.io/afk-pg-taken-2026113010 created")) {
  const asked: { args: string[]; input?: string }[] = [];
  const k = async (args: string[], input?: string) => {
    asked.push({ args, input });
    return args.includes("create") ? create : list;
  };
  return { k, asked };
}

describe("take-base-backup (AFK-12382)", () => {
  it("names the Backup for the UTC hour, never as the schedule names its own", () => {
    expect(takenName(NOW)).toBe("afk-pg-taken-2026113010");
    expect(takenName(new Date("2026-12-01T00:05:00+01:00"))).toBe("afk-pg-taken-2026113023");
    expect(takenName(NOW)).toMatch(/^afk-pg-taken-[0-9]{10}$/);
  });

  it("makes exactly the Backup the taker's policy admits, where every base of afk-pg has ended", async () => {
    const { k, asked } = kube(ran(true, listed({ name: "afk-pg-nightly-20261130090000", phase: "failed" }, { name: "afk-pg-nightly-20261130020000", phase: "completed" })));
    const r = await takeBase(k, "afk", NOW);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^made Backup afk-pg-taken-2026113010 in afk/);
    expect(asked.map((a) => a.args)).toEqual([
      ["-n", "afk", "get", "backups.postgresql.cnpg.io", "-o", "json"],
      ["create", "-f", "-"],
    ]);
    expect(JSON.parse(asked[1].input!)).toEqual({
      apiVersion: "postgresql.cnpg.io/v1",
      kind: "Backup",
      metadata: { name: "afk-pg-taken-2026113010", namespace: "afk", labels: { "cnpg.io/scheduled-backup": "afk-pg-nightly" } },
      spec: { cluster: { name: "afk-pg" }, method: "plugin", pluginConfiguration: { name: "barman-cloud.cloudnative-pg.io" }, target: "primary" },
    });
    expect(JSON.parse(asked[1].input!)).toEqual(takenBackup("afk", NOW));
  });

  it("refuses while any base of afk-pg runs, one with no phase yet included, and makes nothing", async () => {
    for (const phase of ["running", "started", "pending", "walArchivingFailing", ""]) {
      const { k, asked } = kube(ran(true, listed({ name: "afk-pg-nightly-20261130020000", phase: "completed" }, { name: "afk-pg-nightly-20261201090000", phase, startedAt: "2026-12-01T09:00:02Z" })));
      const r = await takeBase(k, "afk", NOW);
      expect(r.code, phase).toBe(1);
      expect(r.out, phase).toContain(`refused: a base of afk-pg is under way, so nothing was taken: afk-pg-nightly-20261201090000 (${phase || "no phase yet"}, started 2026-12-01T09:00:02Z)`);
      expect(asked.map((a) => a.args[0]), phase).toEqual(["-n"]);
    }
    const { k } = kube(ran(true, listed({ name: "afk-pg-taken-2026113009" })));
    expect((await takeBase(k, "afk", NOW)).out).toContain("afk-pg-taken-2026113009 (no phase yet, made 2026-11-30T10:27:19Z)");
  });

  it("reads another cluster's running Backup as no bar", async () => {
    const { k, asked } = kube(ran(true, listed({ name: "other-1", cluster: "other", phase: "running" })));
    expect((await takeBase(k, "afk", NOW)).code).toBe(0);
    expect(asked).toHaveLength(2);
  });

  it("says a base taken this hour already stands where the create meets AlreadyExists", async () => {
    const { k } = kube(ran(true, listed()), ran(false, 'Error from server (AlreadyExists): backups.postgresql.cnpg.io "afk-pg-taken-2026113010" already exists'));
    expect(await takeBase(k, "afk", NOW)).toEqual({ code: 1, out: "refused: afk-pg-taken-2026113010 already stands, a base taken this hour, so nothing more was taken" });
  });

  it("takes nothing where the list can't be read, or the create fails otherwise", async () => {
    const unread = await takeBase(kube(ran(false, "Error from server (Forbidden): backups is forbidden")).k, "afk", NOW);
    expect(unread).toMatchObject({ code: 1 });
    expect(unread.out).toMatch(/^afk-pg's Backups couldn't be read, so nothing was taken: .*Forbidden/);
    expect((await takeBase(kube(ran(true, "not json")).k, "afk", NOW)).out).toBe("afk-pg's Backups read as no list, so nothing was taken");
    const refused = await takeBase(kube(ran(true, listed()), ran(false, "admission webhook denied: afk-pg's backup taker may only create")).k, "afk", NOW);
    expect(refused.out).toMatch(/^making afk-pg-taken-2026113010 failed: admission webhook denied/);
  });

  it("is declared on a helm step only with the namespace and a credential of its own", () => {
    const hub = { name: "hub", spec: { kind: "helm", credential: "minted:afk-deliver-hub/afk-deliver-hub", context: "afk-hub-cluster" } } as never;
    const spec = (s: object) => ({ afk: "take-base-backup" as const, description: "takes a base", config: {}, steps: [{ step: "hub", context: null, namespace: null, credential: null, jobs: ["ops_manager"], ...s }] });
    const targets = new Map([["hub", hub]]);
    expect(afkProblem(spec({ namespace: "afk", credential: "minted:afk-pg-backup-taker/afk-pg-backup-taker" }), targets)).toBeNull();
    expect(afkProblem(spec({ credential: "minted:afk-pg-backup-taker/afk-pg-backup-taker" }), targets)).toMatch(/names the namespace of its workloads/);
    expect(afkProblem(spec({ namespace: "afk", credential: "minted:afk-deliver-hub/afk-deliver-hub" }), targets)).toMatch(/the credential the step is delivered with/);
    expect(afkProblem({ ...spec({ namespace: "afk", credential: "minted:afk-pg-backup-taker/afk-pg-backup-taker" }), config: { cluster: "other" } }, targets)).toMatch(/config doesn't fit/);
    expect(describeAfk(spec({}))[0]).toMatch(/^afk's take-base-backup: Takes one base backup of afk-pg now/);
  });
});
