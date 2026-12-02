/**
 * A cell pod's Chromium trusting its egress gateway's CA (AFK-1357). The
 * gateway ends TLS for an inspected host with a certificate from the cell's
 * own CA (ADR 0072). Node, curl, git and Python read the bundle the runner
 * writes, but Chromium on Linux reads only NSS: the user's database at
 * `$HOME/.pki/nssdb`, where a root added with trust `C,,` is trusted for
 * TLS servers. So the runner adds the CA there at boot, with the runner
 * image's `certutil`, replacing whatever an earlier boot of the same disk
 * added (a cell's CA can be reissued). Every Chromium in the pod reads that
 * database, a product's own test browsers included, and nothing else is
 * trusted by it. Node's own modules only, and only erasable TypeScript: the
 * runner imports it with node's type stripping.
 */
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

/** The CA's name in the database. */
export const GATEWAY_CA_NICKNAME = "afk cell gateway";

/** Where Chromium on Linux reads its user's NSS database. */
export function nssDbDir(home: string): string {
  return path.join(/*turbopackIgnore: true*/ home, ".pki", "nssdb");
}

/**
 * Add the CA in `caFile` to `home`'s NSS database, trusted for TLS servers,
 * making the database where there is none. Throws where certutil fails; the
 * runner logs that and boots on, since a browser refusing an inspected host
 * is the whole of what is lost.
 */
export function trustGatewayCa(certutil: string, home: string, caFile: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = nssDbDir(home);
  const db = `sql:${dir}`;
  const run = (args: string[]) => execFileSync(certutil, args, { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(path.join(/*turbopackIgnore: true*/ dir, "cert9.db"))) run(["-N", "-d", db, "--empty-password"]);
  try {
    run(["-D", "-d", db, "-n", GATEWAY_CA_NICKNAME]);
  } catch {
    // None there yet.
  }
  run(["-A", "-d", db, "-n", GATEWAY_CA_NICKNAME, "-t", "C,,", "-i", caFile]);
}
