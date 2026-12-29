import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const run = promisify(execFile);
/**
 * The real clock, which the chart's scripts read a stamp's age against: they
 * run as processes of their own, so the moved `Date` of `pnpm
 * test:moved-clock` never reaches them, and the stand-in API server stamps
 * its objects by this clock too (AFK-8742).
 */
const scriptNow = () => performance.timeOrigin + performance.now();

describe.skipIf(!helm)("the hub chart's afk-home snapshots (AFK-4954)", () => {
  const render = (...set: string[]) => {
    const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])]);
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const on = () => render("server.homeSnapshots.enabled=true");
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const pod = (docs: any[], name: string) => find(docs, "CronJob", name).spec.jobTemplate.spec.template.spec;
  const script = (docs: any[], name: string) => pod(docs, name).containers[0].command[2] as string;

  it("renders nothing until an installation switches it on", () => {
    const docs = render();
    expect(docs.filter((d) => d.metadata?.name?.startsWith("afk-home-"))).toEqual([]);
  });

  it("snapshots afk-home daily in afk's own class, keeping 30 days, and checks weekly", () => {
    const docs = on();
    const snap = find(docs, "CronJob", "afk-home-snapshot");
    expect(snap.spec.schedule).toBe("30 2 * * *");
    const env = Object.fromEntries(pod(docs, "afk-home-snapshot").containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env).toEqual({ CLAIM: "afk-home", CLASS: "afk-home-snapshots", KEEP_DAYS: "30" });
    expect(find(docs, "CronJob", "afk-home-restore-claim").spec.schedule).toBe("0 4 * * 0");
    expect(find(docs, "CronJob", "afk-home-restore-check").spec.schedule).toBe("0 4 * * 0");
    // restore-drill.sh finds each one's Jobs by this label.
    for (const name of ["afk-home-snapshot", "afk-home-restore-claim", "afk-home-restore-check"]) {
      expect(find(docs, "CronJob", name).spec.jobTemplate.metadata.labels).toEqual({ app: name });
    }
  });

  it("snapshots the share's claim in mode nfs", () => {
    const docs = render("server.homeSnapshots.enabled=true", "server.replicas=2", "server.sharedHome.mode=nfs");
    expect(pod(docs, "afk-home-snapshot").containers[0].env[0]).toEqual({ name: "CLAIM", value: "afk-home-shared" });
  });

  it("lets the claim maker make claims and read pods but never start one, and the check reach nothing", () => {
    const docs = on();
    const rules = (name: string) => find(docs, "Role", name).rules as any[];
    const grants = (name: string) => rules(name).flatMap((r: any) => r.resources.flatMap((res: string) => r.verbs.map((v: string) => `${res}:${v}${r.resourceNames ? `@${r.resourceNames}` : ""}`)));
    expect(grants("afk-home-snapshot")).toEqual(["volumesnapshots:get", "volumesnapshots:list", "volumesnapshots:create", "volumesnapshots:delete"]);
    expect(grants("afk-home-restore-claim")).toEqual([
      "volumesnapshots:list",
      "persistentvolumeclaims:get@afk-home",
      "persistentvolumeclaims:create",
      "persistentvolumeclaims:get@afk-home-restore-check",
      "persistentvolumeclaims:delete@afk-home-restore-check",
      "jobs:list",
      "pods:get",
      "pods:list",
    ]);
    expect(find(docs, "Role", "afk-home-restore-check")).toBeUndefined();
    expect(docs.filter((d) => d.kind === "RoleBinding" && d.subjects?.some((s: any) => s.name === "afk-home-restore-check"))).toEqual([]);

    // pvc-protection keeps the claim while the check's finished pod names it.
    expect(find(docs, "CronJob", "afk-home-restore-check").spec.jobTemplate.spec.ttlSecondsAfterFinished).toBe(600);
    const check = pod(docs, "afk-home-restore-check");
    expect(check.automountServiceAccountToken).toBe(false);
    expect(find(docs, "ServiceAccount", "afk-home-restore-check").automountServiceAccountToken).toBe(false);
    expect(check.volumes).toEqual([{ name: "restored", persistentVolumeClaim: { claimName: "afk-home-restore-check", readOnly: true } }]);
    expect(check.containers[0].volumeMounts).toEqual([{ name: "restored", mountPath: "/restored", readOnly: true }]);
    const fence = find(docs, "NetworkPolicy", "afk-home-restore-check-egress").spec;
    expect(fence).toEqual({ podSelector: { matchLabels: { app: "afk-home-restore-check" } }, policyTypes: ["Egress"] });
    // The API server on 443, or on 6443 where it runs on the node, as k3s's does (AFK-15215).
    for (const name of ["afk-home-snapshot", "afk-home-restore-claim"]) {
      expect(find(docs, "CiliumNetworkPolicy", `${name}-egress`).spec.egress).toEqual([
        { toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }, { port: "6443", protocol: "TCP" }] }] },
      ]);
    }
  });

  describe("its scripts, against a stand-in API server", () => {
    let dir: string;
    let server: http.Server;
    let port: number;
    const state = { snapshots: new Map<string, any>(), claims: new Map<string, any>(), jobs: [] as any[], pods: [] as any[], stuck: false, calls: [] as string[] };
    const DAY = 86400000;

    beforeAll(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "afk-home-snapshots-"));
      fs.mkdirSync(path.join(dir, "sa"));
      fs.writeFileSync(path.join(dir, "sa/namespace"), "afk");
      fs.writeFileSync(path.join(dir, "sa/token"), "t");
      fs.writeFileSync(path.join(dir, "sa/ca.crt"), "");
      server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const url = new URL(req.url!, "http://x");
          state.calls.push(`${req.method} ${url.pathname}`);
          const send = (code: number, obj?: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj ?? {})); };
          const snaps = url.pathname.match(/^\/apis\/snapshot\.storage\.k8s\.io\/v1\/namespaces\/afk\/volumesnapshots(?:\/(.+))?$/);
          const claims = url.pathname.match(/^\/api\/v1\/namespaces\/afk\/persistentvolumeclaims(?:\/(.+))?$/);
          if (snaps) {
            const name = snaps[1];
            if (req.method === "POST") {
              const s = JSON.parse(body);
              s.metadata.creationTimestamp = new Date(scriptNow()).toISOString();
              s.status = { readyToUse: true, restoreSize: "128Gi" };
              state.snapshots.set(s.metadata.name, s);
              return send(201, s);
            }
            if (req.method === "DELETE") return state.snapshots.delete(name!) ? send(200) : send(404);
            if (name) return state.snapshots.has(name) ? send(200, state.snapshots.get(name)) : send(404);
            return send(200, { items: [...state.snapshots.values()].filter((s) => url.searchParams.get("labelSelector") === `afk.dev/home-snapshot=${s.metadata.labels["afk.dev/home-snapshot"]}`) });
          }
          if (claims) {
            const name = claims[1];
            if (req.method === "POST") { const c = JSON.parse(body); state.claims.set(c.metadata.name, c); return send(201, c); }
            if (req.method === "DELETE") return state.claims.has(name!) ? (state.stuck || state.claims.delete(name!), send(200)) : send(404);
            return state.claims.has(name!) ? send(200, state.claims.get(name!)) : send(404);
          }
          if (url.pathname === "/apis/batch/v1/namespaces/afk/jobs") return send(200, { items: state.jobs });
          if (url.pathname === "/api/v1/namespaces/afk/pods") {
            return send(200, { items: state.pods.filter((p) => url.searchParams.get("labelSelector") === `job-name=${p.metadata.labels["job-name"]}`) });
          }
          send(404);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      port = (server.address() as any).port;
    });
    afterAll(() => {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // The pod's own paths, here in a scratch directory, and plain HTTP to the stand-in.
    const local = (js: string) => js
      .replaceAll("/var/run/secrets/kubernetes.io/serviceaccount", path.join(dir, "sa"))
      .replaceAll("/scripts/kube.js", path.join(dir, "kube.js"))
      .replaceAll("/restored/afk", path.join(dir, "restored/afk"))
      .replace('require("node:https")', 'require("node:http")')
      // Its waits, at once.
      .replace("setTimeout(r, ms)", "setTimeout(r, 0)");
    const node = async (js: string, env: Record<string, string> = {}) => {
      try {
        const { stdout } = await run("node", ["-e", local(js)], { env: { ...process.env, KUBERNETES_SERVICE_HOST: "127.0.0.1", KUBERNETES_SERVICE_PORT: String(port), ...env } });
        return { code: 0, out: stdout.trim() };
      } catch (e: any) {
        return { code: e.code as number, out: String(e.stdout).trim() };
      }
    };
    const docs = helm ? on() : [];
    const prepare = () => fs.writeFileSync(path.join(dir, "kube.js"), local(find(docs, "ConfigMap", "afk-home-snapshots").data["kube.js"]));
    const old = (name: string, daysAgo: number, ready = true) => state.snapshots.set(name, {
      metadata: { name, labels: { "afk.dev/home-snapshot": "afk-home" }, creationTimestamp: new Date(scriptNow() - daysAgo * DAY).toISOString() },
      status: { readyToUse: ready, restoreSize: "128Gi" },
    });

    it("takes a snapshot of afk-home and deletes those over 30 days old", async () => {
      prepare();
      state.snapshots.clear();
      old("afk-home-old", 31);
      old("afk-home-recent", 29);
      const env = Object.fromEntries(pod(docs, "afk-home-snapshot").containers[0].env.map((e: any) => [e.name, e.value]));
      const { code, out } = await node(script(docs, "afk-home-snapshot"), env);
      expect(out).toMatch(/^afk-home-snapshot: afk-home-\d{8}t\d{4} ready \(128Gi\); 2 kept, 1 over 30 days deleted$/);
      expect(code).toBe(0);
      expect([...state.snapshots.keys()].sort()).toEqual([expect.stringMatching(/^afk-home-\d{8}t\d{4}$/), "afk-home-recent"].sort());
      const made = [...state.snapshots.values()].find((s) => !s.metadata.name.endsWith("recent"));
      expect(made.spec).toEqual({ volumeSnapshotClassName: "afk-home-snapshots", source: { persistentVolumeClaimName: "afk-home" } });
    });

    it("never deletes the newest ready snapshot, however old", async () => {
      prepare();
      state.snapshots.clear();
      old("afk-home-ancient", 40);
      // Today's, which the stand-in makes ready: then only today's is kept.
      const { out } = await node(script(docs, "afk-home-snapshot"), { CLAIM: "afk-home", CLASS: "afk-home-snapshots", KEEP_DAYS: "30" });
      expect(out).toMatch(/1 kept, 1 over 30 days deleted$/);
    });

    it("makes the scratch claim from the newest ready snapshot, and deletes it once the check has ended", async () => {
      prepare();
      state.snapshots.clear();
      state.claims.clear();
      state.calls = [];
      old("afk-home-a", 2);
      old("afk-home-b", 1);
      old("afk-home-c", 0.5, false);
      state.claims.set("afk-home", { spec: { storageClassName: "managed-csi" } });
      state.jobs = [{ metadata: { name: "afk-home-restore-check-1", creationTimestamp: new Date(scriptNow()).toISOString() }, status: { conditions: [{ type: "Complete", status: "True" }] } }];
      state.pods = [
        { metadata: { labels: { "job-name": "afk-home-restore-check-0" } }, status: { containerStatuses: [{ state: { terminated: { message: "last week's" } } }] } },
        { metadata: { labels: { "job-name": "afk-home-restore-check-1" } }, status: { containerStatuses: [{ state: { terminated: { message: '{"gitRepos":3}' } } }] } },
      ];
      const { code, out } = await node(script(docs, "afk-home-restore-claim"), { CLAIM: "afk-home" });
      expect(out.split("\n")).toEqual([
        "afk-home-restore-claim: afk-home-restore-check made from afk-home-b",
        'afk-home-restore-claim: afk-home-b; the check passed {"gitRepos":3}; afk-home-restore-check deleted',
      ]);
      expect(code).toBe(0);
      expect(state.calls).toContain("POST /api/v1/namespaces/afk/persistentvolumeclaims");
      expect(state.claims.has("afk-home-restore-check")).toBe(false);
    });

    it("fails where the claim is still there once the check has ended", async () => {
      prepare();
      state.claims.set("afk-home", { spec: { storageClassName: "managed-csi" } });
      state.jobs = [{ metadata: { name: "afk-home-restore-check-3", creationTimestamp: new Date(scriptNow()).toISOString() }, status: { conditions: [{ type: "Complete", status: "True" }] } }];
      state.pods = [];
      state.stuck = true;
      try {
        const { code, out } = await node(script(docs, "afk-home-restore-claim"), { CLAIM: "afk-home" });
        expect(out).toMatch(/the check passed; afk-home-restore-check still there after 20 minutes$/);
        expect(code).toBe(1);
        // And next week's run won't make one over it.
        const again = await node(script(docs, "afk-home-restore-claim"), { CLAIM: "afk-home" });
        expect(again.out).toBe("afk-home-restore-claim: an earlier afk-home-restore-check is still there after 20 minutes");
        expect(again.code).toBe(1);
      } finally {
        state.stuck = false;
        state.claims.delete("afk-home-restore-check");
      }
    });

    it("fails where the check failed, and still deletes the claim", async () => {
      prepare();
      state.claims.set("afk-home", { spec: { storageClassName: "managed-csi" } });
      state.jobs = [{ metadata: { name: "afk-home-restore-check-2", creationTimestamp: new Date(scriptNow()).toISOString() }, status: { conditions: [{ type: "Failed", status: "True" }] } }];
      const { code, out } = await node(script(docs, "afk-home-restore-claim"), { CLAIM: "afk-home" });
      expect(out).toMatch(/the check failed; afk-home-restore-check deleted$/);
      expect(code).toBe(1);
      expect(state.claims.has("afk-home-restore-check")).toBe(false);
    });

    it("counts the restored disk's git repos, transcripts, clips and stills", async () => {
      const home = path.join(dir, "restored/afk");
      for (const d of ["git/afk/afk.git/objects", "git/afk/afk-deploy.git", "git/fixture/app.git", "cells/transcripts/s1", "cells/transcripts/s2", "clips/AFK-1", "stills"]) fs.mkdirSync(path.join(home, d), { recursive: true });
      for (const f of ["cells/transcripts/s1/a.jsonl", "cells/transcripts/s1/b.jsonl", "cells/transcripts/s2/a.jsonl", "clips/AFK-1/x.webm", "clips/AFK-1/y.webm", "stills/1.png"]) fs.writeFileSync(path.join(home, f), "");
      fs.mkdirSync(path.join(dir, "restored/secrets"), { recursive: true });
      const { code, out } = await node(script(docs, "afk-home-restore-check"));
      expect(JSON.parse(out)).toEqual({ gitRepos: 3, transcripts: 3, clips: 2, stills: 1 });
      expect(code).toBe(0);
    });

    it("fails a restored disk with no git repo on it", async () => {
      fs.rmSync(path.join(dir, "restored/afk/git"), { recursive: true });
      const { code, out } = await node(script(docs, "afk-home-restore-check"));
      expect(out).toMatch(/^no git repo on the restored disk: /);
      expect(code).toBe(1);
    });
  });
});
