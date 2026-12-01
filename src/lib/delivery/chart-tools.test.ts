import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The `charts` check's machine has what its tests skip without (AFK-6789):
 * helm, at the version the hub delivers with, and openssl, which the
 * backup reader's and the proxy's stand-in servers make certificates with.
 * Its command sets AFK_CHARTS_CHECK, so there a missing tool fails the check
 * rather than letting every chart test skip, as they did at landing before
 * it. A run of the project elsewhere, in a Do's pod or on a Mac, skips this.
 */

const ROOT = path.resolve(__dirname, "../../..");

describe.runIf(process.env.AFK_CHARTS_CHECK === "1")("the charts check's machine", () => {
  it("runs helm at images/hub/Dockerfile's HELM_VERSION", () => {
    const pinned = readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8").match(/^ARG HELM_VERSION=(\S+)/m)?.[1];
    expect(pinned).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(execFileSync("helm", ["version", "--short"], { encoding: "utf8" })).toMatch(new RegExp(`^${pinned!.replace(/\./g, "\\.")}\\+`));
  });

  it("has openssl", () => {
    expect(execFileSync("openssl", ["version"], { encoding: "utf8" })).toMatch(/SSL/);
  });
});
