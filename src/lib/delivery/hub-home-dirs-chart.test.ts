import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, chmodSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// Where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

describe.skipIf(!helm)("the hub chart's home-dirs init container (AFK-5551)", () => {
  // The AWS sample with a rehearsal's seed beside it, whose init container runs after home-dirs.
  const server = (...set: string[]) => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/aws/hub/values.yaml"), "-f", path.join(__dirname, "hub-aws-seed.values.yaml"), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const docs = parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    return docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec;
  };
  const names = (spec: any) => (spec.initContainers ?? []).map((c: any) => c.name);

  it("runs first, ahead of seed, mounting only the home disk, where a mount nests in it", () => {
    const noAccounts = ["server.claudeAccountsSecret=", "seed.account=", "seed.secretsManager.claudeAccounts=null"];
    const noApp = ["server.githubAppSecret=", "seed.secretsManager.githubApp=null"];
    for (const set of [[], noAccounts, noApp]) {
      const spec = server(...set);
      expect(names(spec)[0]).toBe("home-dirs");
      expect(names(spec)).toContain("seed");
      expect(spec.initContainers[0].volumeMounts).toEqual([{ name: "home", mountPath: "/data" }]);
    }
  });

  it("runs where neither mount is set too, since nothing else makes HOME (AFK-11350)", () => {
    const neither = ["server.githubAppSecret=", "server.claudeAccountsSecret=", "seed.account=", "seed.secretsManager=null"];
    expect(names(server(...neither))[0]).toBe("home-dirs");
    expect(names(server(...neither, "seedFixture=false"))).toEqual(["home-dirs"]);
  });

  it("makes /data/home on the local sample, which sets no secret mount (AFK-11350)", () => {
    const out = execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "deploy/local/hub/values.yaml")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const docs = parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    const spec = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec;
    expect(spec.containers[0].env).toContainEqual({ name: "HOME", value: "/data/home" });
    expect(names(spec)[0]).toBe("home-dirs");
    expect(spec.initContainers[0].command[2]).toMatch(/mkdir -p \/data\/home\/\.afk /);
  });

  it("covers /data/afk with two servers, whose lander mount nests there, mounts or none (AFK-6719)", () => {
    const neither = ["server.githubAppSecret=", "server.claudeAccountsSecret=", "seed.account=", "seed.secretsManager=null"];
    const two = ["server.replicas=2", "server.sharedHome.mode=nfs"];
    for (const set of [two, [...two, ...neither]]) {
      const spec = server(...set);
      expect(names(spec)[0]).toBe("home-dirs");
      expect(spec.initContainers[0].command[2]).toMatch(/aside \/data\/afk\nmkdir -p \/data\/afk\n/);
      expect(spec.containers[0].volumeMounts).toContainEqual({ name: "lander", mountPath: "/data/afk/lander" });
    }
    expect(server().initContainers[0].command[2]).not.toContain("/data/afk");
  });

  it("renames a directory it can't write aside within its parent, makes it again, and is a no-op after", () => {
    const script: string = server("server.replicas=2", "server.sharedHome.mode=nfs").initContainers[0].command[2];
    const dir = mkdtempSync(path.join(tmpdir(), "home-dirs-"));
    try {
      const data = path.join(dir, "data");
      mkdirSync(path.join(data, "home/.afk/accounts"), { recursive: true });
      mkdirSync(path.join(data, "secrets"));
      for (const d of ["home/.afk", "home", "secrets"]) chmodSync(path.join(data, d), 0o555);
      mkdirSync(path.join(data, "afk"));
      chmodSync(path.join(data, "afk"), 0o555);
      // Root may write a 0555 directory all the same, as in the charts check's pod: there the tree is nobody's, and so is the script.
      const nobody = process.getuid?.() === 0 ? 65534 : null;
      if (nobody !== null) execFileSync("chown", ["-R", `${nobody}:${nobody}`, dir]);
      const run = () => execFileSync("sh", ["-ec", script.replaceAll("/data", data)], { encoding: "utf8", ...(nobody !== null ? { uid: nobody, gid: nobody } : {}) });
      const first = run();
      expect(first).toMatch(/home-dirs: .*\/data\/home was not writable/);
      expect(first).toMatch(/home-dirs: .*\/data\/secrets was not writable/);
      expect(first).toMatch(/home-dirs: .*\/data\/afk was not writable/);
      for (const d of ["home", "home/.afk", "secrets", "afk"]) expect(statSync(path.join(data, d)).mode & 0o200).toBe(0o200);
      const aside = readdirSync(data).filter((n) => n.startsWith(".root-made-"));
      expect(aside.map((n) => n.replace(/-\d{8}T\d{6}Z$/, "")).sort()).toEqual([".root-made-afk", ".root-made-home", ".root-made-secrets"]);
      expect(existsSync(path.join(data, aside.find((n) => n.includes("home"))!, ".afk/accounts"))).toBe(true);
      expect(run()).toBe("");
    } finally {
      execFileSync("chmod", ["-R", "u+w", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
