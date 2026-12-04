import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The shell image's sign-in helper (AFK-4805): the exec call in the
 * installation's kube contexts. Driven with a stub `az` and `kubelogin`, under
 * `script` for a terminal where a case needs one, with the helper's own stdout
 * and stderr sent to files, as kubectl captures them.
 */

const ROOT = path.resolve(__dirname, "../..");
const HELPER = path.join(ROOT, "images/shell/afk-kube-signin");
const TENANT = "00000000-0000-0000-0000-000000000000";
const SERVER = "11111111-1111-1111-1111-111111111111";

const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { cwd: tmpdir() }).status === 0;
const tools = has("script") && has("flock") && has("setsid") && has("bash");

const AZ = `#!/bin/bash
s="$AFK_TEST_STATE"
case "$1" in
  account) [ -f "$s/signed-in" ] && echo sub-1; exit 0 ;;
  login)
    echo "$* V2=$AZURE_CORE_LOGIN_EXPERIENCE_V2" >> "$s/logins"
    echo "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD1234 to authenticate." >&2
    sleep 0.5
    touch "$s/signed-in"
    echo '[{"id":"sub-1"}]' ;;
esac
`;
const KUBELOGIN = `#!/bin/bash
echo "$*" >> "$AFK_TEST_STATE/kubelogin"
echo '{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1beta1","status":{"token":"tok"}}'
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world(signedIn = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-kube-signin-"));
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const state = path.join(dir, "state");
  for (const d of [bin, home, state]) mkdirSync(d);
  writeFileSync(path.join(bin, "az"), AZ);
  writeFileSync(path.join(bin, "kubelogin"), KUBELOGIN);
  chmodSync(path.join(bin, "az"), 0o755);
  chmodSync(path.join(bin, "kubelogin"), 0o755);
  if (signedIn) writeFileSync(path.join(state, "signed-in"), "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, AFK_TEST_STATE: state };
  const call = `${HELPER} --tenant ${TENANT} --server-id ${SERVER}`;
  const read = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8") : "");
  /** Run `line` in bash on a terminal of its own, returning what reached the terminal. */
  const onTerminal = (line: string) => {
    const r = spawnSync("script", ["-qec", line, "/dev/null"], { cwd: dir, env, encoding: "utf8", timeout: 20_000 });
    return { status: r.status, terminal: r.stdout };
  };
  return { dir, env, call, read, onTerminal, logins: () => read("state/logins").trim().split("\n").filter(Boolean), kubelogin: () => read("state/kubelogin") };
}

describe.skipIf(!tools)("the shell image's sign-in helper (AFK-4805)", () => {
  it("signs in once by device code, with the prompt on the terminal while kubectl's output is captured, then returns kubelogin's token", () => {
    const w = world();
    const { status, terminal } = w.onTerminal(`${w.call} >out 2>err`);
    expect(status).toBe(0);
    expect(terminal).toContain("enter the code ABCD1234");
    expect(w.read("out")).toContain('"token":"tok"');
    expect(w.read("out")).not.toContain("ABCD1234");
    expect(w.read("err")).toBe("");
    expect(w.logins()).toEqual([`login --use-device-code --tenant ${TENANT} --allow-no-subscriptions V2=off`]);
    expect(w.kubelogin().trim()).toBe(`get-token --login azurecli --server-id ${SERVER} --tenant-id ${TENANT}`);
  });

  it("asks for no sign-in where az already holds one for the tenant", () => {
    const w = world(true);
    const out = execFileSync("setsid", ["-w", "bash", "-c", w.call], { cwd: path.dirname(HELPER), env: w.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(out).toContain('"token":"tok"');
    expect(w.logins()).toEqual([]);
  });

  it("signs in once for two kubectl calls at once", () => {
    const w = world();
    const { status, terminal } = w.onTerminal(`${w.call} >out1 2>err1 & ${w.call} >out2 2>err2; wait`);
    expect(status).toBe(0);
    expect(w.logins()).toHaveLength(1);
    expect(terminal.match(/ABCD1234/g)).toHaveLength(1);
    expect(w.read("out1")).toContain('"token":"tok"');
    expect(w.read("out2")).toContain('"token":"tok"');
  });

  it("fails at once, in one line naming the sign-in, with no terminal", () => {
    const w = world();
    const started = Date.now();
    const r = spawnSync("setsid", ["-w", "bash", "-c", w.call], { cwd: path.dirname(HELPER), env: w.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toEqual([`afk-kube-signin: not signed in to Azure and no terminal to sign in on: run az login --use-device-code --tenant ${TENANT}`]);
    expect(w.logins()).toEqual([]);
  });
});
