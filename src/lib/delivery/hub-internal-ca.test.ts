import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The hub's internal CA, published by install.sh (AFK-4937): publish_internal_ca
 * from deploy/hub/internal-ca.sh, sourced as install.sh sources it, against a
 * kubectl that answers the Secret's lookup as told and keeps what it is asked
 * to apply in a file, the stand-in's cluster.
 */
const ROOT = path.join(__dirname, "../../..");
const CA = "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n";
const NOT_FOUND = 'Error from server (NotFound): secrets "afk-internal-ca" not found';
const REFUSED = "The connection to the server api.hub.example:443 was refused - did you specify the right host or port?";

const dir = mkdtempSync(path.join(tmpdir(), "internal-ca-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// FAKE_ANSWERS: one word per lookup, in turn (the last repeats): ok, empty,
// notfound or refused. A configmap's dry run prints its value between markers,
// so the bytes published are the bytes read.
writeFileSync(
  path.join(dir, "kubectl"),
  `#!/usr/bin/env bash
case "$*" in
  *"get secret afk-internal-ca"*)
    n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0); echo $((n + 1)) > "$FAKE_COUNT"
    read -ra answers <<<"$FAKE_ANSWERS"
    a=\${answers[n]:-\${answers[-1]}}
    case "$a" in
      ok) printf %s "$FAKE_B64" ;;
      empty) ;;
      notfound) echo '${NOT_FOUND}' >&2; exit 1 ;;
      refused) echo '${REFUSED}' >&2; exit 1 ;;
    esac ;;
  *"create configmap afk-internal-ca"*)
    prev=; for a in "$@"; do
      case "$a" in --from-literal=ca.crt=*) v=\${a#--from-literal=ca.crt=} ;; esac
      [ "$prev" = -n ] && ns=$a; prev=$a
    done
    printf '### configmap %s\\n%s\\n### end\\n' "$ns" "$v" ;;
  *"apply"*) cat >> "$FAKE_CLUSTER" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
);
chmodSync(path.join(dir, "kubectl"), 0o755);

let run = 0;
function publish(mode: "apply" | "diff", answers: string, b64 = Buffer.from(CA).toString("base64")) {
  run += 1;
  const cluster = path.join(dir, `cluster-${run}`);
  const script = `set -euo pipefail
CTX=fixture
k() { kubectl --context "$CTX" "$@"; }
. "${ROOT}/deploy/delivery.sh"
. "${ROOT}/deploy/hub/internal-ca.sh"
publish_internal_ca`;
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      AFK_DELIVERY_MODE: mode,
      AFK_CA_WAIT: "0",
      FAKE_ANSWERS: answers,
      FAKE_B64: b64,
      FAKE_COUNT: path.join(dir, `count-${run}`),
      FAKE_CLUSTER: cluster,
    },
  });
  const applied = existsSync(cluster) ? readFileSync(cluster, "utf8") : "";
  const lookups = Number(readFileSync(path.join(dir, `count-${run}`), "utf8"));
  return { ...r, applied, lookups };
}

/** The value each namespace's ConfigMap carries, from what was applied or printed. */
function published(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/### configmap (\S+)\n([\s\S]*?)\n### end\n/g)) out[m[1]] = m[2];
  return out;
}

describe("publish_internal_ca (AFK-4937)", () => {
  it("applying, retries a failed lookup and publishes the certificate, without its trailing newline as today", () => {
    const r = publish("apply", "refused refused ok");
    expect(r.status, r.stderr).toBe(0);
    expect(r.lookups).toBe(3);
    expect(published(r.applied)).toEqual({ openbao: CA.trimEnd(), afk: CA.trimEnd() });
  });

  it("applying, a lookup that keeps failing exits 1 quoting kubectl, and nothing is applied", () => {
    const r = publish("apply", "refused");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("The lookup of Secret cert-manager/afk-internal-ca failed 3 times");
    expect(r.stderr).toContain(REFUSED);
    expect(r.applied).toBe("");
  });

  it("applying, NotFound is retried and then fails, since the certificate was Ready", () => {
    const r = publish("apply", "notfound");
    expect(r.status).toBe(1);
    expect(r.lookups).toBe(3);
    expect(r.stderr).toContain(NOT_FOUND);
    expect(r.applied).toBe("");
  });

  it("applying, a Secret with no ca.crt exits 1 naming it", () => {
    const r = publish("apply", "empty");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Secret cert-manager/afk-internal-ca holds no ca.crt");
    expect(r.applied).toBe("");
  });

  it("applying, a ca.crt that isn't a PEM certificate exits 1 without echoing it", () => {
    const r = publish("apply", "ok", Buffer.from("not a certificate").toString("base64"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Secret cert-manager/afk-internal-ca holds a ca.crt that isn't a PEM certificate");
    expect(r.stderr).not.toContain("not a certificate\n");
    expect(r.applied).toBe("");
  });

  it("in diff mode, NotFound (a first install) publishes the placeholder at once", () => {
    const r = publish("diff", "notfound");
    expect(r.status, r.stderr).toBe(0);
    expect(r.lookups).toBe(1);
    expect(r.stdout).toContain("### afk-manifest client\n");
    expect(published(r.stdout)).toEqual({ openbao: "issued on apply", afk: "issued on apply" });
  });

  it("in diff mode, the certificate where the lookup works", () => {
    const r = publish("diff", "ok");
    expect(r.status, r.stderr).toBe(0);
    expect(published(r.stdout)).toEqual({ openbao: CA.trimEnd(), afk: CA.trimEnd() });
  });

  it("in diff mode, any other failure exits 1, and so does a Secret with no ca.crt", () => {
    const failed = publish("diff", "refused");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(REFUSED);
    expect(failed.stdout).not.toContain("### afk-manifest");
    const empty = publish("diff", "empty");
    expect(empty.status).toBe(1);
    expect(empty.stdout).not.toContain("### afk-manifest");
  });
});
