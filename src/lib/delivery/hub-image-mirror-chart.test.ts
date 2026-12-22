import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// afk-pg's image through the account's pull-through cache (AFK-2149), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const MIRROR = "444455556666.dkr.ecr.eu-west-2.amazonaws.com";

const render = (...set: string[]) => {
  const out = helmTemplate([
    "template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk",
    "-f", path.join(ROOT, "examples/aws/hub/values.yaml"),
    ...set.flatMap((s) => ["--set-string", s]),
  ]);
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const cluster = (docs: any[]) => docs.find((d) => d.kind === "Cluster" && d.metadata.name === "afk-pg");
const hubImages = (docs: any[]) =>
  JSON.parse(docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers[0].env.find((e: any) => e.name === "AFK_HUB_IMAGES").value);

describe.skipIf(!helm)("afk-pg's image through the account's cache (AFK-2149)", () => {
  it("names the Cluster's image as afk-image-mirror rewrites its pods', and tells the server the image as pinned", () => {
    const plain = render();
    const pinned: string = cluster(plain).spec.imageName;
    expect(pinned).toMatch(/^ghcr\.io\/cloudnative-pg\/postgresql:.+@sha256:[0-9a-f]{64}$/);

    const docs = render(`imageMirror=${MIRROR}`);
    expect(cluster(docs).spec.imageName).toBe(`${MIRROR}/github/${pinned.slice("ghcr.io/".length)}`);
    expect(hubImages(docs).postgres).toBe(pinned);
  });

  it("leaves an image on a host the cache doesn't serve as it is", () => {
    const own = "registry.example.com/postgresql:18@sha256:" + "a".repeat(64);
    expect(cluster(render(`imageMirror=${MIRROR}`, `postgres.imageName=${own}`)).spec.imageName).toBe(own);
  });
});
