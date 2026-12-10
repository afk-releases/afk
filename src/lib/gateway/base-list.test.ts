import { describe, expect, it } from "vitest";
import { BASE_LIST, CHROME_FOR_TESTING, MCR_DATA, baseHostsShown, baseListFor } from "./base-list";
import type { CellRegistries } from "../cells/types";
import { openVariant, researchVariant } from "./orders";

const modeOf = (host: string, port = 443) => BASE_LIST.find((e) => e.host === host && (e.port ?? 443) === port)?.mode;

describe("afk's base list", () => {
  it("tunnels both of Docker Hub's blob CDNs, since a blob read is redirected to either (AFK-1525)", () => {
    expect(modeOf("production.cloudflare.docker.com")).toBe("tunnel");
    expect(modeOf("production.cloudfront.docker.com")).toBe("tunnel");
  });

  it("tunnels containers.dev, whose control manifest a toolchain build's devcontainer CLI reads (AFK-1525)", () => {
    expect(modeOf("containers.dev")).toBe("tunnel");
  });

  it("tunnels the OS mirrors on :80, since apt fetches over plain HTTP, and Ubuntu's on :443 too (AFK-1525)", () => {
    for (const host of ["deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com", "dl-cdn.alpinelinux.org"]) expect(modeOf(host, 80)).toBe("tunnel");
    for (const host of ["archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com"]) expect(modeOf(host)).toBe("tunnel");
  });

  it("reads each host on a frontend that serves another site for its Host through a listener, GET and HEAD alone (AFK-13663)", () => {
    // Each answered for www.python.org (Fastly), www.google.com or GCS (Google) or www.bing.com (Microsoft) through a tunnel by its own SNI.
    const fronting = [
      "pypi.org", "files.pythonhosted.org", "index.rubygems.org", "static.crates.io", "index.crates.io", "pkg-containers.githubusercontent.com",
      "deb.debian.org", "security.debian.org", "dl-cdn.alpinelinux.org",
      "dl.k8s.io", "cdn.dl.k8s.io",
      "proxy.golang.org", "sum.golang.org", "fonts.googleapis.com", "fonts.gstatic.com", "mirror.gcr.io",
      "mcr.microsoft.com",
    ];
    for (const host of fronting) expect(BASE_LIST.find((e) => e.host === host && !e.port), host).toEqual({ host, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] });
  });

  it("reads MCR's blob hosts each by its exact name, GET and HEAD alone, and tunnels none of MCR's edge (AFK-13747)", () => {
    // MCR's 307 for a blob, a config blob included, names one of these by where its reader is (westeurope from Dev Squad's hub, 10 Dec 2026).
    expect(MCR_DATA).toContain("westeurope.data.mcr.microsoft.com");
    for (const host of MCR_DATA) expect(BASE_LIST.find((e) => e.host === host && !e.port), host).toEqual({ host, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] });
    expect(BASE_LIST.filter((e) => /(^|\.)mcr\.microsoft\.com$/.test(e.host) && e.mode !== "inspect")).toEqual([]);
  });

  it("names kubectl's and helm's release hosts, which afk's own devcontainer fetches (AFK-12862)", () => {
    for (const host of ["dl.k8s.io", "cdn.dl.k8s.io", "get.helm.sh"]) expect(modeOf(host), host).toBeDefined();
  });

  it("reads OSV's bucket inspected, GET and HEAD alone, and tunnels no host on a shared storage frontend (AFK-13641)", () => {
    expect(BASE_LIST.find((e) => e.host === "osv-vulnerabilities.storage.googleapis.com")).toEqual({ host: "osv-vulnerabilities.storage.googleapis.com", mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] });
    const shared = BASE_LIST.filter((e) => /(\.storage\.googleapis\.com|\.blob\.core\.windows\.net|\.s3[.-].*amazonaws\.com)$/.test(e.host));
    expect(shared.filter((e) => e.mode === "tunnel")).toEqual([]);
  });

  describe("Google's shared storage frontend, for Playwright's Chrome for Testing (AFK-12862)", () => {
    const entry = BASE_LIST.find((e) => e.host === "storage.googleapis.com")!;
    // As the gateway routes an inspected entry with no keys: the first rule whose methods and path match, on the path as sent.
    const passes = (method: string, path: string) => entry.rules!.some((r) => r.methods.includes(method) && new RegExp(r.path!).test(path));
    const object = "/chrome-for-testing-public/131.0.6778.85/linux64/chrome-headless-shell-linux64.zip";

    it("is inspected with nothing put in, a read of the Chrome for Testing bucket alone", () => {
      expect(entry).toEqual({ host: "storage.googleapis.com", mode: "inspect", rules: [{ methods: ["GET", "HEAD"], path: CHROME_FOR_TESTING }] });
      expect(passes("GET", object)).toBe(true);
      expect(passes("HEAD", object)).toBe(true);
    });

    it("refuses a write to the bucket", () => {
      expect(passes("PUT", object)).toBe(false);
      expect(passes("POST", object)).toBe(false);
      expect(passes("POST", "/upload/storage/v1/b/chrome-for-testing-public/o")).toBe(false);
    });

    it("refuses another bucket, however its path is spelt", () => {
      for (const path of [
        "/another-bucket/object",
        "/chrome-for-testing-public-copy/object",
        "/chrome-for-testing-public",
        "/chrome-for-testing-public/../another-bucket/object",
        "/chrome-for-testing-public/./x/../../another-bucket/object",
        "/chrome-for-testing-public/%2e%2e/another-bucket/object",
        "/chrome-for-testing-public%2F..%2Fanother-bucket/object",
        "/chrome-for-testing-public/x%2F..%2F..%2Fanother-bucket",
        "/chrome-for-testing-public//another-bucket/object",
      ]) {
        expect(passes("GET", path), path).toBe(false);
      }
    });
  });

  it("names each host and port once", () => {
    const keys = BASE_LIST.map((e) => `${e.host}:${e.port ?? 443}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("is shown host by host, each once, with :80 named apart (AFK-1525)", () => {
    const shown = baseHostsShown();
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown).toEqual(expect.arrayContaining(["deb.debian.org", "deb.debian.org:80", "github.com"]));
    expect(shown).toHaveLength(BASE_LIST.length);
  });
});

describe("afk's base list on a cell with registries of its own (AFK-2149)", () => {
  const registries: CellRegistries = { codeartifact: { domain: "afk-test-cell", owner: "444455556666", region: "eu-west-2", npm: "npm", pypi: "pypi", assets: "assets-111122223333-eu-west-2" } };
  const list = baseListFor(registries);
  const hosts = new Set(list.map((e) => e.host));

  it("names no public package or image registry, MCR included", () => {
    for (const host of ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "ghcr.io", "registry-1.docker.io", "auth.docker.io", "quay.io", "mcr.microsoft.com", ...MCR_DATA, "mirror.gcr.io"]) {
      expect(hosts.has(host), host).toBe(false);
    }
  });

  it("reads the domain's repositories, the token put in, and fetches npm's tarballs from the domain's own bucket", () => {
    expect(list.find((e) => e.codeartifact)).toEqual({
      host: "afk-test-cell-444455556666.d.codeartifact.eu-west-2.amazonaws.com",
      mode: "inspect",
      rules: [{ methods: ["GET", "HEAD"] }],
      codeartifact: { domain: "afk-test-cell", owner: "444455556666", region: "eu-west-2" },
    });
    expect(list.find((e) => e.host === "assets-111122223333-eu-west-2.s3.eu-west-2.amazonaws.com")).toEqual({ host: "assets-111122223333-eu-west-2.s3.eu-west-2.amazonaws.com", mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] });
  });

  it("keeps GitHub's code, the toolchains' downloads and the OS mirrors", () => {
    for (const host of ["github.com", "api.github.com", "nodejs.org", "mise.jdx.dev", "deb.debian.org", "crates.io", "proxy.golang.org"]) expect(hosts.has(host), host).toBe(true);
  });

  it("leaves research the registry and its bucket inspected, opening only afk's own read-only hosts", () => {
    const research = openVariant(researchVariant("p1", []), list);
    const of = (host: string) => research.entries.filter((e) => e.host === host);
    expect(of("afk-test-cell-444455556666.d.codeartifact.eu-west-2.amazonaws.com")).toEqual([]);
    expect(of("assets-111122223333-eu-west-2.s3.eu-west-2.amazonaws.com")).toEqual([]);
    expect(of("github.com")).toEqual([{ host: "github.com", mode: "tunnel" }]);
  });

  it("is afk's whole list on a cell with none, and shown as the cell is sent it", () => {
    expect(baseListFor(null)).toBe(BASE_LIST);
    expect(baseHostsShown(registries)).toContain("afk-test-cell-444455556666.d.codeartifact.eu-west-2.amazonaws.com");
    expect(baseHostsShown(registries)).not.toContain("registry.npmjs.org");
  });
});
