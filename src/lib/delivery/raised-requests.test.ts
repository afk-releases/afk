import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffObjects, quantityOf, raisedRequests, type Raise } from "./helm";

/**
 * A raised CPU or memory request, read from the live and merged objects
 * kubectl diff writes (AFK-9593), never from the diff's changed lines,
 * which can't tell a request from a limit.
 */

const deployment = (containers: { name: string; requests?: Record<string, string>; limits?: Record<string, string> }[]) => ({
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: "afk-cell-agent", namespace: "afk-cell-fixture" },
  spec: { template: { spec: { containers: containers.map((c) => ({ name: c.name, image: "agent", resources: { ...(c.requests ? { requests: c.requests } : {}), ...(c.limits ? { limits: c.limits } : {}) } })) } } },
});

describe("raisedRequests", () => {
  it("reads quantities in Kubernetes' units", () => {
    expect(quantityOf("500m")).toBe(0.5);
    expect(quantityOf("1Gi")).toBe(2 ** 30);
    expect(quantityOf("1.5")).toBe(1.5);
    expect(quantityOf("1e3")).toBe(1000);
    expect(quantityOf("lots")).toBeNull();
  });

  it("names a container whose request rises, never one whose limit alone does", () => {
    const live = deployment([{ name: "agent", requests: { cpu: "500m", memory: "512Mi" }, limits: { memory: "1Gi" } }]);
    expect(raisedRequests("Deployment", live, deployment([{ name: "agent", requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "1Gi" } }]))).toEqual(["container agent: memory 512Mi → 1Gi"]);
    expect(raisedRequests("Deployment", live, deployment([{ name: "agent", requests: { cpu: "500m", memory: "512Mi" }, limits: { memory: "4Gi" } }]))).toEqual([]);
    // A lower request, or the same one written otherwise, raises nothing.
    expect(raisedRequests("Deployment", live, deployment([{ name: "agent", requests: { cpu: "0.25", memory: "0.5Gi" } }]))).toEqual([]);
    // A container the live object lacks raises from nothing.
    expect(raisedRequests("Deployment", live, deployment([{ name: "agent", requests: { cpu: "500m", memory: "512Mi" } }, { name: "sidecar", requests: { cpu: "100m" } }]))).toEqual(["container sidecar: cpu none → 100m"]);
  });

  it("reads a CronJob's and a PodTemplate's pod spec where each keeps it", () => {
    const cron = (cpu: string) => ({ kind: "CronJob", spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: "c", resources: { requests: { cpu } } }] } } } } } });
    expect(raisedRequests("CronJob", cron("1"), cron("2"))).toEqual(["container c: cpu 1 → 2"]);
    const template = (memory: string) => ({ kind: "PodTemplate", template: { spec: { containers: [{ name: "buildkitd", resources: { requests: { memory } } }] } } });
    expect(raisedRequests("PodTemplate", template("2Gi"), template("3Gi"))).toEqual(["container buildkitd: memory 2Gi → 3Gi"]);
  });
});

describe("diffObjects reads raised requests from kubectl's objects", () => {
  let dir = "";
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it("collects a raise beside the diff, from an object live on both sides", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-raised-"));
    for (const side of ["LIVE", "MERGED"]) mkdirSync(path.join(dir, side));
    const file = "apps.v1.Deployment.afk-cell-fixture.afk-cell-agent";
    writeFileSync(path.join(dir, "LIVE", file), JSON.stringify(deployment([{ name: "agent", requests: { memory: "512Mi" } }])));
    writeFileSync(path.join(dir, "MERGED", file), JSON.stringify(deployment([{ name: "agent", requests: { memory: "1Gi" } }])));
    // A new object raises nothing: there is no live one to raise over.
    writeFileSync(path.join(dir, "LIVE", "apps.v1.Deployment.afk-cell-fixture.zot"), "");
    writeFileSync(path.join(dir, "MERGED", "apps.v1.Deployment.afk-cell-fixture.zot"), JSON.stringify(deployment([{ name: "zot", requests: { memory: "1Gi" } }])));
    const raised: Raise[] = [];
    const diff = await diffObjects(path.join(dir, "LIVE"), path.join(dir, "MERGED"), raised);
    expect(diff).toContain("1Gi");
    expect(raised).toEqual([{ what: "Deployment/afk-cell-agent", lines: ["container agent: memory 512Mi → 1Gi"] }]);
  });
});
