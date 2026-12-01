import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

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

/** The value every container of the chart's pods is given for `name`, as rendered for environment `env`. */
function rendered(env: string, name: string): string[] {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      path.join(ROOT, "deploy/integration/chart"),
      "-n",
      "devsquad-afk-integration",
      ...[`env=${env}`, "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out)
    .map((d) => d.toJS())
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
});
