import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { inZot } from "../../../cell-agent/templates.mts";

/**
 * A pinned copy of afk that takes `default` from a release is given its
 * toolchain as the release row records it, under the cell's Zot host
 * (AFK-4392, AFK-4395); the installation's own names it without the host.
 * The chart trims the host from either, as it does the runner's, so the
 * slim cell's agent names the session pod's image in Zot with the host
 * once (AFK-6231).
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
const ZOT = "zot.cell.afk.example.com";
const DIGEST = `sha256:${"e".repeat(64)}`;

/** The image the slim cell's session pod gets, for the chart rendered with this `cell.toolchain.image`. */
function sessionImage(toolchain: string): string {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      path.join(ROOT, "deploy/integration/chart"),
      "-n",
      "devsquad-afk-integration",
      ...["env=do-copy-081d33c-3fa9", "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", `cell.runner=${ZOT}/release/runner@${DIGEST}`, `cell.toolchain.image=${toolchain}`, "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const values = parseAllDocuments(out)
    .map((d) => d.toJS())
    .flatMap((d) => d?.spec?.template?.spec?.containers ?? [])
    .flatMap((c: { env?: { name: string; value?: string }[] }) => (c.env ?? []).filter((e) => e.name === "AFK_CELL_TOOLCHAIN").map((e) => e.value ?? ""));
  expect(values.length).toBeGreaterThan(0);
  const images = new Set(values.map((v) => inZot({ zotHost: ZOT }, JSON.parse(v).image as string)));
  expect(images.size).toBe(1);
  return [...images][0];
}

describe.skipIf(!helm)("a copy's toolchain in afk's chart (AFK-6231)", () => {
  it("names a release's toolchain under the Zot host once", () => {
    expect(sessionImage(`${ZOT}/release/default@${DIGEST}`)).toBe(`${ZOT}/release/default@${DIGEST}`);
  });

  it("names the installation's host-less toolchain as before", () => {
    expect(sessionImage(`afk/default:2.2.5@${DIGEST}`)).toBe(`${ZOT}/afk/default:2.2.5@${DIGEST}`);
  });
});
