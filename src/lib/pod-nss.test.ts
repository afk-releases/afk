import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATEWAY_CA_NICKNAME, nssDbDir, trustGatewayCa } from "./pod-nss.ts";

/** NSS's certutil where this machine has one (Homebrew's nss on a Mac); the lander's container has none. */
function findCertutil(): string | null {
  try {
    return execFileSync("sh", ["-c", "command -v certutil"], { cwd: os.tmpdir(), encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}
const CERTUTIL = findCertutil();

function makeCa(dir: string, cn: string): string {
  const file = path.join(dir, `${cn}.crt`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", `/CN=${cn}`, "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", path.join(dir, `${cn}.key`), "-out", file], { cwd: os.tmpdir(), stdio: "ignore" });
  return file;
}

function listed(home: string): string {
  return execFileSync(CERTUTIL!, ["-L", "-d", `sql:${nssDbDir(home)}`], { cwd: os.tmpdir(), encoding: "utf8" });
}

describe.skipIf(!CERTUTIL)("the gateway's CA in Chromium's NSS database", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("makes the database and trusts the CA for TLS servers", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pod-nss-"));
    const home = path.join(dir, "home");
    trustGatewayCa(CERTUTIL!, home, makeCa(dir, "cell-a"));
    expect(listed(home)).toMatch(new RegExp(`${GATEWAY_CA_NICKNAME}\\s+C,,`));
    const pem = execFileSync(CERTUTIL!, ["-L", "-d", `sql:${nssDbDir(home)}`, "-n", GATEWAY_CA_NICKNAME, "-a"], { cwd: os.tmpdir(), encoding: "utf8" });
    expect(execFileSync("openssl", ["x509", "-noout", "-subject"], { cwd: os.tmpdir(), input: pem, encoding: "utf8" })).toContain("cell-a");
  });

  it("replaces an earlier boot's CA rather than adding beside it", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pod-nss-"));
    const home = path.join(dir, "home");
    trustGatewayCa(CERTUTIL!, home, makeCa(dir, "cell-a"));
    trustGatewayCa(CERTUTIL!, home, makeCa(dir, "cell-b"));
    expect(listed(home).split("\n").filter((l) => l.startsWith(GATEWAY_CA_NICKNAME))).toHaveLength(1);
    const pem = execFileSync(CERTUTIL!, ["-L", "-d", `sql:${nssDbDir(home)}`, "-n", GATEWAY_CA_NICKNAME, "-a"], { cwd: os.tmpdir(), encoding: "utf8" });
    expect(execFileSync("openssl", ["x509", "-noout", "-subject"], { cwd: os.tmpdir(), input: pem, encoding: "utf8" })).toContain("cell-b");
  });

  it("throws where the CA is no certificate", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pod-nss-"));
    expect(() => trustGatewayCa(CERTUTIL!, path.join(dir, "home"), path.join(dir, "missing.crt"))).toThrow();
  });
});
