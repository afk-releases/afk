import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCaBundle } from "./shell-agent-core";

/**
 * The installation's CA in a shell pod (AFK-8593): the agent writes the
 * public roots and the mounted CA into one file in the pod's memory before
 * any shell starts, so every tool trusts the CA beside the public roots,
 * never in their place.
 */

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-shell-ca-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROOTS = "-----BEGIN CERTIFICATE-----\nroots\n-----END CERTIFICATE-----";
const CA = "-----BEGIN CERTIFICATE-----\ninstallation\n-----END CERTIFICATE-----\n";

describe("the shell agent's CA bundle", () => {
  it("writes the public roots whole, then the installation's CA, read-only", () => {
    const d = scratch();
    writeFileSync(path.join(d, "roots.crt"), ROOTS);
    writeFileSync(path.join(d, "ca.crt"), CA);
    const out = ensureCaBundle(path.join(d, "ca.crt"), path.join(d, "bundle.crt"), path.join(d, "roots.crt"));
    expect(out).toBe(path.join(d, "bundle.crt"));
    expect(readFileSync(out!, "utf8")).toBe(`${ROOTS}\n${CA}`);
    expect(statSync(out!).mode & 0o777).toBe(0o444);
  });

  it("writes it again over one already there", () => {
    const d = scratch();
    writeFileSync(path.join(d, "roots.crt"), ROOTS);
    writeFileSync(path.join(d, "ca.crt"), CA);
    writeFileSync(path.join(d, "bundle.crt"), "stale", { mode: 0o444 });
    ensureCaBundle(path.join(d, "ca.crt"), path.join(d, "bundle.crt"), path.join(d, "roots.crt"));
    expect(readFileSync(path.join(d, "bundle.crt"), "utf8")).toBe(`${ROOTS}\n${CA}`);
  });

  it("writes nothing where the pod mounts no CA", () => {
    const d = scratch();
    writeFileSync(path.join(d, "roots.crt"), ROOTS);
    expect(ensureCaBundle(path.join(d, "ca.crt"), path.join(d, "bundle.crt"), path.join(d, "roots.crt"))).toBeNull();
    expect(() => statSync(path.join(d, "bundle.crt"))).toThrow();
  });
});
