import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cellCommonName, signWithOwnCa } from "./certificates";

const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-ca-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function openssl(...args: string[]): string {
  return execFileSync("openssl", args, { cwd: dir, encoding: "utf8" });
}

function csrFor(cn: string): string {
  openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${cn.replace(/\W/g, "")}.key`, "-subj", `/CN=${cn}`, "-out", "req.csr");
  return readFileSync(path.join(dir, "req.csr"), "utf8");
}

describe("a cell's certificate where the hub holds its own CA (AFK-1210)", () => {
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=afk-integration machines", "-days", "30", "-out", "ca.crt");

  it("signs the cell's own request, for client auth alone, for 48 hours, with the CA's certificate beside it", async () => {
    const cellId = "0b5e3c2a-1111-4222-8333-944455556666";
    const signed = await signWithOwnCa(cellCommonName(cellId), csrFor(cellCommonName(cellId)), dir);
    const cert = new X509Certificate(signed.certificate);
    const ca = new X509Certificate(readFileSync(path.join(dir, "ca.crt")));
    expect(cert.subject).toContain(`CN=${cellCommonName(cellId)}`);
    expect(cert.verify(ca.publicKey)).toBe(true);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
    expect(cert.ca).toBe(false);
    const hours = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 3600_000;
    expect(hours).toBeCloseTo(48, 0);
    expect(signed.ca).toBe(readFileSync(path.join(dir, "ca.crt"), "utf8"));
    expect(signed.notAfter).toBe(new Date(cert.validTo).toISOString());
  });

  it("refuses a request for any other subject, so a join token mints only its own cell's", async () => {
    await expect(signWithOwnCa(cellCommonName("cell-a"), csrFor(cellCommonName("cell-b")), dir)).rejects.toThrow("must be CN=afk-cell:cell-a, not afk-cell:cell-b");
  });
});
