import { describe, expect, it, vi } from "vitest";

/*
 * What an environment says of itself (AFK-1368): each writer keeps its own
 * keys, and a Do's own environment reports its machines door and its CA's
 * certificate (AFK-1683), never the key beside it.
 */

const cluster = vi.hoisted(() => ({ maps: new Map<string, { metadata: { resourceVersion: string }; data: Record<string, string> }>(), writes: 0 }));
vi.mock("./cells/kube", () => ({
  ownNamespace: () => "do-afk-1683",
  kube: () => ({
    get: async (at: string) => cluster.maps.get(at) ?? null,
    create: async (at: string, body: { metadata: { name: string }; data: Record<string, string> }) => {
      cluster.writes++;
      cluster.maps.set(`${at}/${body.metadata.name}`, { metadata: { resourceVersion: "1" }, data: body.data });
      return {};
    },
    replace: async (at: string, body: { metadata: { resourceVersion?: string }; data: Record<string, string> }) => {
      cluster.writes++;
      if (body.metadata.resourceVersion !== cluster.maps.get(at)?.metadata.resourceVersion) throw new Error("conflict");
      cluster.maps.set(at, { metadata: { resourceVersion: String(Number(body.metadata.resourceVersion) + 1) }, data: body.data });
      return {};
    },
  }),
}));

const { doorReport, reportsDoor, writeReport, DOOR_CA_KEY, DOOR_KEY } = await import("./environment-report");
const { environmentKey } = await import("./gateway/environment-token");

const AT = "/api/v1/namespaces/do-afk-1683/configmaps/afk-environment-report";
const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
/** A key's PEM block beside it, built here so no scanner reads a literal for a key. */
const KEY = ["BEGIN", "END"].map((w) => `-----${w} EC ${"PRIVATE"} KEY-----`).join("\nx\n") + "\n";

describe("an environment's report", () => {
  it("merges each writer's keys into what is there, so the release proof and the door never erase each other", async () => {
    await writeReport({ "release-proof": "{}" });
    await writeReport({ [DOOR_KEY]: "https://afk-machines.do-afk-1683.svc:8443", [DOOR_CA_KEY]: "ca" });
    await writeReport({ "release-proof": '{"state":"passed"}' });
    expect(cluster.maps.get(AT)?.data).toEqual({ "release-proof": '{"state":"passed"}', [DOOR_KEY]: "https://afk-machines.do-afk-1683.svc:8443", [DOOR_CA_KEY]: "ca" });
  });

  it("reports a door only on a board a hub deployed, with its CA's directory and an https door, reading the certificate alone (AFK-1683)", () => {
    const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: "do-afk-1683-afk.cell.example.org", AFK_CELLS_CA_DIR: "/etc/afk-cells-ca", AFK_URL: "https://afk-machines.do-afk-1683.svc:8443" };
    const read: string[] = [];
    expect(doorReport(env, (p) => (read.push(p), CA))).toEqual({ [DOOR_KEY]: env.AFK_URL, [DOOR_CA_KEY]: CA.trim() });
    expect(read).toEqual(["/etc/afk-cells-ca/ca.crt"]);
    expect(reportsDoor({ ...env, AFK_ENVIRONMENT_DRIVER_KEY: "" })).toBe(false);
    expect(reportsDoor({ ...env, AFK_CELLS_CA_DIR: "" })).toBe(false);
    expect(reportsDoor({ ...env, AFK_URL: "http://127.0.0.1:2350" })).toBe(false);
    expect(doorReport({ ...env, AFK_CELLS_CA_DIR: "" }, () => CA)).toBeNull();
    expect(() => doorReport(env, () => `${CA}${KEY}`)).toThrow(/not one certificate/);
    expect(() => doorReport(env, () => `${KEY}${CA}`)).toThrow(/not one certificate/);
    expect(() => doorReport(env, () => `${CA}${KEY}${CA}`)).toThrow(/not one certificate/);
  });
});
