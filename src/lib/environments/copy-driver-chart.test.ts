import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { designHostOf } from "../gateway/copy-driver";

/**
 * afk's chart marks a pinned copy's board (AFK-4347), so the copy's driver
 * is an Admin of its clients there (`driverIsCopyAdmin`), and integration's
 * board stays unmarked, so its driver stays a Member.
 */

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const HOST = "integration-afk.cell.afk.example.com";

/** Every document the chart renders for environment `env`. */
function docs(env: string, host = HOST): any[] {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      path.join(ROOT, "deploy/integration/chart"),
      "-n",
      "devsquad-afk-integration",
      ...[`env=${env}`, "image=hub", `host=${host}`, "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS());
}

/** The value every container of the chart's pods is given for `name`, as rendered for environment `env`. */
function rendered(env: string, name: string): string[] {
  return docs(env)
    .flatMap((d) => [...(d?.spec?.template?.spec?.containers ?? []), ...(d?.spec?.template?.spec?.initContainers ?? [])])
    .flatMap((c: { env?: { name: string; value?: string }[] }) => (c.env ?? []).filter((e) => e.name === name).map((e) => e.value ?? ""));
}

describe.skipIf(!helm)("a pinned copy's driver in afk's chart (AFK-4347)", () => {
  it("marks a copy's board, and only a copy's", () => {
    const copy = rendered("do-copy-081d33c-3fa9", "AFK_ENVIRONMENT_COPY");
    expect(copy.length).toBeGreaterThan(0);
    expect(new Set(copy)).toEqual(new Set(["1"]));
    expect(new Set(rendered("integration", "AFK_ENVIRONMENT_COPY"))).toEqual(new Set([""]));
  });

  // A copy's design origin (AFK-13013, ADR 0066): a host of its own, apart from the board's, routed to the designs port.
  it("gives a copy's design origin a host of its own, routed to the designs port, named as the gateway names it", () => {
    const designs = designHostOf(HOST)!;
    expect(new Set(rendered("do-copy-081d33c-3fa9", "AFK_DESIGN_ORIGIN"))).toEqual(new Set([`https://${designs}`]));
    expect(new Set(rendered("do-copy-081d33c-3fa9", "AFK_BOARD_ORIGIN"))).toEqual(new Set([`https://${HOST}`]));
    const route = docs("do-copy-081d33c-3fa9").find((d) => d?.kind === "HTTPRoute" && d.metadata.name === "afk-integration-designs");
    expect(route.spec.hostnames).toEqual([designs]);
    expect(route.spec.rules).toEqual([
      {
        matches: [{ method: "GET" }, { method: "HEAD" }],
        filters: [{ type: "RequestHeaderModifier", requestHeaderModifier: { remove: ["cookie"] } }],
        backendRefs: [{ name: "afk-hub", port: 2354 }],
      },
    ]);
    // The board's route still names only the board's host.
    expect(docs("do-copy-081d33c-3fa9").find((d) => d?.metadata?.name === "afk-integration-board").spec.hostnames).toEqual([HOST]);
  });

  it("refuses to render a design origin whose label passes 63 characters", () => {
    expect(() => docs("do-copy-081d33c-3fa9", `${"a".repeat(56)}.cell.example.com`)).toThrow(/the design origin's label passes 63 characters/);
  });
});
