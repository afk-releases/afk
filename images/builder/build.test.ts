import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { aptDayOf, FILES_MAX, indexOf, joinPlatforms, platformEntry, platformsOf, run, serviceFiles, serviceRepository, splitRepository, toolchainBuilds } from "./build.mts";

/** The toolchain builder (AFK-1070): what it hands back of a service's files, and where it puts a service's image. */

const dir = mkdtempSync(path.join(tmpdir(), "afk-builder-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(path.join(dir, "kc", "theme"), { recursive: true });
writeFileSync(path.join(dir, "kc", "subjects.json"), '{"users":[]}');
writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(FILES_MAX + 1));

const svc = (name: string, files: { source: string; target: string }[]) =>
  ({ name, image: "x", build: null, command: null, entrypoint: null, env: {}, ports: [], aliases: [name], health: null, user: null, workingDir: null, files, scratch: [] });

describe("the day a build names", () => {
  it("is the UTC day, whatever the hour, so a devcontainer.json's step keyed to it moves once a day (AFK-10753)", () => {
    expect(aptDayOf(new Date("2026-11-28T23:59:59Z"))).toBe("2026-11-28");
    expect(aptDayOf(new Date("2026-11-29T00:00:00Z"))).toBe("2026-11-29");
    expect(aptDayOf(new Date("2026-11-29T01:30:00+02:00"))).toBe("2026-11-28");
  });
});

describe("a service's files", () => {
  it("are read at the toolchain's commit, base64, by their repo path", () => {
    const r = serviceFiles(dir, [svc("kc", [{ source: "kc/subjects.json", target: "/opt/import/subjects.json" }])]);
    expect(r.refused).toEqual([]);
    expect(Buffer.from(r.files["kc/subjects.json"], "base64").toString()).toBe('{"users":[]}');
  });

  it("refuse a directory, a missing file, one outside the repo and a ConfigMap's worth too many, naming why", () => {
    const r = serviceFiles(dir, [
      svc("theme", [{ source: "kc/theme", target: "/opt/theme" }]),
      svc("gone", [{ source: "nope.json", target: "/x" }]),
      svc("out", [{ source: "../etc/passwd", target: "/x" }]),
      svc("big", [{ source: "big.bin", target: "/x" }]),
    ]);
    expect(r.files).toEqual({});
    expect(r.refused.map((x) => [x.service, x.why])).toEqual([
      ["theme", "kc/theme is a directory: a sidecar mounts files only"],
      ["gone", "nope.json isn't in the repo at this commit"],
      ["out", "../etc/passwd is outside the repo"],
      ["big", `its files take the pod's ConfigMap past ${FILES_MAX} bytes`],
    ]);
  });
});

describe("a service's image", () => {
  it("is pushed under the toolchain, where the build's sign-in reaches", () => {
    expect(serviceRepository("agent:8084/products/p/toolchain", "Keycloak_Theme")).toBe("agent:8084/products/p/toolchain/keycloak_theme");
    expect(splitRepository("agent:8084/products/p/toolchain")).toEqual({ host: "agent:8084", name: "products/p/toolchain" });
  });
});

describe("the builder's echo of what it runs (AFK-1531)", () => {
  it("names no gateway token, so the build's log, which the hub keeps, holds none", async () => {
    const token = "afkgw1.img-1.c1.p1.build.1700000000.1700003600.abcdef";
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (written.push(String(chunk)), true));
    try {
      await run(process.execPath, ["-e", "", "--", `HTTPS_PROXY=http://img-1:${token}@afk-gateway.ns.svc:3128`]);
    } finally {
      spy.mockRestore();
    }
    const echo = written.join("");
    expect(echo).toContain("▶ ");
    expect(echo).toContain("HTTPS_PROXY=http://img-1:***@afk-gateway.ns.svc:3128");
    expect(echo).not.toContain("afkgw1.img-1");
  });
});

describe("a toolchain for two platforms (AFK-5535)", () => {
  const a = { work: "/work", config: "/work/.devcontainer/afk-toolchain.json", repository: "agent:8084/products/p/toolchain", tag: "c".repeat(40) };
  const platformArg = (args: string[]) => args[args.indexOf("--platform") + 1];
  const nameArg = (args: string[]) => args[args.indexOf("--image-name") + 1];

  it("is one devcontainer build per platform, each naming one platform and pushed under its own tag", () => {
    const builds = toolchainBuilds({ ...a, platform: "linux/arm64,linux/amd64" });
    expect(builds.map(platformArg)).toEqual(["linux/arm64", "linux/amd64"]);
    expect(builds.map(nameArg)).toEqual([`${a.repository}:${a.tag}-arm64`, `${a.repository}:${a.tag}-amd64`]);
    for (const b of builds) expect(b).toContain(`type=image,name=${nameArg(b)},push=true,oci-mediatypes=true`);
  });

  it("is the one build under the commit's own tag where the cell names one platform", () => {
    const builds = toolchainBuilds({ ...a, platform: "linux/arm64" });
    expect(builds).toHaveLength(1);
    expect(platformArg(builds[0])).toBe("linux/arm64");
    expect(nameArg(builds[0])).toBe(`${a.repository}:${a.tag}`);
    expect(platformsOf(" linux/arm64 , linux/amd64 ")).toEqual(["linux/arm64", "linux/amd64"]);
  });

  it("takes a platform's one manifest from an index BuildKit pushed, and refuses what names none", () => {
    const index = Buffer.from(JSON.stringify({ manifests: [
      { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"1".repeat(64)}`, size: 900, platform: { os: "linux", architecture: "amd64" } },
      { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"2".repeat(64)}`, size: 800, platform: { os: "unknown", architecture: "unknown" } },
    ] }));
    expect(platformEntry("linux/amd64", `sha256:${"9".repeat(64)}`, index)).toEqual({ platform: "linux/amd64", digest: `sha256:${"1".repeat(64)}`, size: 900 });
    expect(() => platformEntry("linux/arm64", `sha256:${"9".repeat(64)}`, index)).toThrow("names 0 manifests");
    expect(() => platformEntry("linux/arm64", `sha256:${"9".repeat(64)}`, Buffer.from('{"mediaType":"application/vnd.docker.distribution.manifest.v2+json"}'))).toThrow("not an OCI image manifest");
  });

  it("is joined under the commit's tag as an index of both platforms' manifests, signed in", async () => {
    const manifests = new Map<string, Buffer>();
    const typed = new Map<string, string>();
    const seen: { method: string; url: string; auth: string | undefined }[] = [];
    const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
    const name = "products/p/toolchain";
    for (const arch of ["arm64", "amd64"]) {
      const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: `sha256:${arch === "arm64" ? "a".repeat(64) : "b".repeat(64)}` } }));
      manifests.set(`${a.tag}-${arch}`, body);
      typed.set(`${a.tag}-${arch}`, "application/vnd.oci.image.manifest.v1+json");
    }
    const server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
      const ref = (req.url ?? "").replace(`/v2/${name}/manifests/`, "");
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          manifests.set(ref, Buffer.concat(chunks));
          typed.set(ref, String(req.headers["content-type"]));
          res.writeHead(201).end();
        });
        return;
      }
      const body = manifests.get(ref);
      if (!body) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": typed.get(ref)!, "docker-content-digest": sha(body) }).end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = path.join(dir, "config.json");
      const auth = Buffer.from("fixture:fixture").toString("base64");
      writeFileSync(config, JSON.stringify({ auths: { [host]: { auth } } }));
      await joinPlatforms(`${host}/${name}`, a.tag, ["linux/arm64", "linux/amd64"], config);
      expect(typed.get(a.tag)).toBe("application/vnd.oci.image.index.v1+json");
      const index = JSON.parse(manifests.get(a.tag)!.toString("utf8"));
      expect(index.manifests).toEqual(["arm64", "amd64"].map((arch) => ({
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: sha(manifests.get(`${a.tag}-${arch}`)!),
        size: manifests.get(`${a.tag}-${arch}`)!.length,
        platform: { os: "linux", architecture: arch },
      })));
      expect(seen.map((s) => s.auth)).toEqual(Array(3).fill(`Basic ${auth}`));
    } finally {
      server.close();
    }
  });

  it("names each platform once, the cell's own first, in the index it writes", () => {
    const doc = JSON.parse(indexOf([{ platform: "linux/arm64", digest: `sha256:${"a".repeat(64)}`, size: 1 }, { platform: "linux/arm/v7", digest: `sha256:${"b".repeat(64)}`, size: 2 }]));
    expect(doc.mediaType).toBe("application/vnd.oci.image.index.v1+json");
    expect(doc.manifests.map((m: { platform: unknown }) => m.platform)).toEqual([{ os: "linux", architecture: "arm64" }, { os: "linux", architecture: "arm", variant: "v7" }]);
  });
});
