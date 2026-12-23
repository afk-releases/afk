import type { CellRegistries, EgressEntry } from "../cells/types";

/**
 * afk's base list (AFK-1000): the hosts every product's sessions, checks and
 * builds reach through their cell's gateway, beneath the product's own.
 *
 * Every product's list is enforced in a cell (AFK-1008), so this is all a
 * session reaches beyond its product's own hosts, its siblings' and research.
 * Only research is open, and the orders tunnel this list's read-only hosts
 * for it (`openVariant` in `orders.ts`). It is a guardrail
 * file (`.afk/guardrails.yaml`), so a landing that changes it waits for the
 * Security lead's verdict once afk holds guardrail changes; each product's own
 * hosts are in afk's store (AFK-1006, `allow-list.ts`). afk's hub and git
 * remote aren't here: a session reaches them through its cell's agent, never
 * the gateway.
 *
 * A host is here only if it is a poor way to leak data (AFK-988's plan,
 * Decided 4). One that takes writes from whoever holds credentials of their
 * own (a git push, a package publish, an image push) is inspected, with
 * reads alone allowed (AFK-1561): a product's sessions, checks and
 * builds read GitHub and the registries and write to none of them. A product
 * that has to write names the host itself, with its own rules and its
 * credential, in place of this one. Read-only hosts and CDNs stay tunnelled,
 * except where they sit on a shared frontend that serves another customer's
 * site for a Host naming it (Fastly's, Google's, Microsoft's edge): those are
 * inspected with reads alone, and their listener holds the Host to their own
 * (AFK-13663).
 * Anthropic's API isn't here: a session reaches its model through the
 * gateway's model listener, which puts its client's own key in, so a key of
 * a session's own reaches nothing.
 */
const tunnel = (...hosts: string[]): EgressEntry[] => hosts.map((host) => ({ host, mode: "tunnel" as const }));
/** The same hosts on port 80, for a client that fetches them over plain HTTP. */
const plainHttp = (...hosts: string[]): EgressEntry[] => hosts.map((host) => ({ host, port: 80, mode: "tunnel" as const }));

/** Reads only: GET and HEAD anywhere, and the POSTs named, each a path that reads. */
const READS = { methods: ["GET", "HEAD"] };
const readOnly = (host: string, ...posts: string[]): EgressEntry => ({ host, mode: "inspect", rules: [READS, ...posts.map((path) => ({ methods: ["POST"], path }))] });
const readsOnly = (...hosts: string[]): EgressEntry[] => hosts.map((host) => readOnly(host));

/** A fetch or clone over git's smart HTTP; a push is `git-receive-pack`, and refused. */
const GIT_UPLOAD_PACK = "^/[^/]+/[^/]+/git-upload-pack$";
/** npm's and pnpm's audit, which install runs: package names and versions go to the registry, and nothing is kept for anyone to read. */
const NPM_AUDIT = "^/-/npm/v1/security/(advisories/bulk|audits(/quick)?)$";
/**
 * The Chrome for Testing bucket, where cdn.playwright.dev sends Playwright's browser downloads: an object of it alone, by a
 * path of plain segments, so no `..`, encoded slash or empty segment reaches another bucket on the same host (AFK-12862).
 */
export const CHROME_FOR_TESTING = "^/chrome-for-testing-public(/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)+$";

/**
 * The regional hosts MCR redirects a blob read to, by where its reader is: each one exact, since afk's CA issues an
 * inspected host one certificate, and a wildcard tunnel would carry a Host for any other Front Door site (AFK-13747).
 * Every `<region>.data.mcr.microsoft.com` that resolved on 10 Dec 2026, of 40 Azure regions tried; a region MCR adds
 * later is refused until it is named here.
 */
export const MCR_DATA = ["centralus", "eastasia", "eastus", "northeurope", "southeastasia", "westcentralus", "westeurope", "westus", "westus2"].map((r) => `${r}.data.mcr.microsoft.com`);

export const BASE_LIST: EgressEntry[] = [
  // The CLI's own traffic (AFK-990's capture), less what a routed session doesn't need and an attacker's own sign-in could write to (AFK-1561).
  ...tunnel("statsig.anthropic.com", "downloads.claude.ai"),
  // GitHub: clones, archives, its API and its packages, read only. Its raw content, release downloads and package blobs are served read-only.
  readOnly("github.com", GIT_UPLOAD_PACK),
  ...readsOnly("api.github.com", "codeload.github.com", "ghcr.io"),
  // GitHub's own frontend sends any other Host to GitHub Pages, which only serves; pkg-containers is on Fastly's shared one (AFK-13663).
  ...tunnel("*.githubusercontent.com"),
  readOnly("pkg-containers.githubusercontent.com"),
  // Package registries: installs, never a publish.
  readOnly("registry.npmjs.org", NPM_AUDIT),
  readOnly("registry.yarnpkg.com", NPM_AUDIT),
  ...readsOnly("crates.io", "rubygems.org"),
  // On Fastly's and Google's frontends, which serve another site for a Host that names it (AFK-13663).
  ...readsOnly("pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org", "index.rubygems.org", "static.crates.io", "index.crates.io"),
  // Toolchains and build-time downloads. containers.dev serves the devcontainer CLI's control manifest, which a toolchain build reads.
  ...tunnel("containers.dev", "nodejs.org", "mise.jdx.dev", "mise-versions.jdx.dev", "cdn.playwright.dev", "playwright.download.prss.microsoft.com", "registry.terraform.io", "releases.hashicorp.com"),
  // kubectl's and helm's releases, which afk's own devcontainer fetches and checks by sha256, so a toolchain build of afk's code
  // works for a client whose lists don't name them (AFK-12862). dl.k8s.io redirects its downloads to cdn.dl.k8s.io.
  // dl.k8s.io is on Fastly, which serves another site for a Host that names it, and its CDN is read the same way (AFK-13663).
  ...readsOnly("dl.k8s.io", "cdn.dl.k8s.io"),
  ...tunnel("get.helm.sh"),
  // Playwright's Chrome for Testing, read from Google's shared storage frontend (AFK-12862): inspected, so the gateway holds the
  // Host to this one (AFK-13641) and the path to the one bucket, and GET and HEAD alone, with nothing put in.
  { host: "storage.googleapis.com", mode: "inspect", rules: [{ methods: ["GET", "HEAD"], path: CHROME_FOR_TESTING }] },
  // Container images. A cell's own pulls go through its Zot's mirrors; these are for a build's own reads (a tag's digest, a devcontainer's base), never a push.
  // Docker Hub redirects a blob read to either of its CDNs, Cloudflare's or CloudFront's (AFK-1525 met CloudFront's from Azure).
  ...readsOnly("registry-1.docker.io", "quay.io"),
  ...tunnel("auth.docker.io", "production.cloudflare.docker.com", "production.cloudfront.docker.com", "cdn01.quay.io", "cdn02.quay.io", "cdn03.quay.io"),
  // Microsoft's edge serves its other sites for a Host that names them (AFK-13663), MCR's blob hosts too (AFK-13747).
  readOnly("mcr.microsoft.com"),
  ...readsOnly(...MCR_DATA),
  // OS packages, which toolchain builds' and checks' setup install (AFK-1457). Their mirrors also on :80, since apt's
  // sources and older Alpine images' repositories name http, its signatures guarding what it fetches (AFK-1525).
  // Debian's and Alpine's are on Fastly, which serves another site for a Host that names it (AFK-13663).
  ...readsOnly("deb.debian.org", "security.debian.org", "dl-cdn.alpinelinux.org"),
  ...tunnel("archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com"),
  ...plainHttp("deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com", "dl-cdn.alpinelinux.org"),
  // Fonts: a design's only network (AFK-962's stills and PDFs, AFK-972's note).
  ...readsOnly("fonts.googleapis.com", "fonts.gstatic.com"),
  // The security scanners' databases (AFK-992's pass): OSV-Scanner's, Semgrep's rules (read only: a scan's upload is a write), Trivy's database.
  // OSV's bucket is read only and never tunnelled (AFK-13641): Google's storage frontend picks the bucket by Host, which only an inspected listener holds to this one.
  ...tunnel("api.osv.dev"),
  readOnly("osv-vulnerabilities.storage.googleapis.com"),
  // Trivy's database, on Google's frontend, which serves another site for a Host that names it (AFK-13663).
  readOnly("mirror.gcr.io"),
  readOnly("semgrep.dev"),
];

/**
 * The public container registries' API hosts a cell with registries of its
 * own drops from its base list, among {@link PUBLIC_REGISTRIES}: those a
 * toolchain build's devcontainers CLI reads images and Features from, which
 * the builder reads through the cell's Zot or refuses by name
 * (`images/builder/registry-mirror.mts`, AFK-14923).
 */
export const PUBLIC_IMAGE_REGISTRIES = ["ghcr.io", "registry-1.docker.io", "quay.io", "mcr.microsoft.com", "mirror.gcr.io"] as const;

/**
 * The public package and image registries a cell with registries of its own
 * reads through those instead (AFK-2149): npm's, Yarn's and PyPI's, which
 * CodeArtifact caches, and the container registries with their CDNs, which
 * the cell's Zot mirrors through the installation's own cache. MCR is among
 * them though no cache serves it, so such a cell reads no MCR image at all.
 * GitHub's code, the toolchains' downloads, OS packages, the other package
 * registries and the scanners' databases stay.
 */
const PUBLIC_REGISTRIES = new Set([
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org",
  ...PUBLIC_IMAGE_REGISTRIES, "pkg-containers.githubusercontent.com", "auth.docker.io",
  "production.cloudflare.docker.com", "production.cloudfront.docker.com", "cdn01.quay.io",
  "cdn02.quay.io", "cdn03.quay.io", ...MCR_DATA,
]);

/**
 * A cell's own registries as its agent said them (AFK-2149), each part held to
 * the shape its cloud gives it, since the hub puts them in a host it sends
 * every gateway; null where it named none or they don't parse, so the cell
 * keeps afk's whole base list.
 */
export function readCellRegistries(v: unknown): CellRegistries | null {
  if (!v || typeof v !== "object") return null;
  const ca = (v as { codeartifact?: unknown }).codeartifact;
  if (!ca || typeof ca !== "object") return null;
  const { domain, owner, region, npm, pypi, assets } = ca as Record<string, unknown>;
  const name = /^[a-z][a-z0-9-]{1,48}[a-z0-9]$/;
  const repo = /^[A-Za-z0-9][A-Za-z0-9._-]{1,99}$/;
  if (typeof domain !== "string" || !name.test(domain)) return null;
  if (typeof owner !== "string" || !/^[0-9]{12}$/.test(owner)) return null;
  if (typeof region !== "string" || !/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(region)) return null;
  if (typeof npm !== "string" || !repo.test(npm) || typeof pypi !== "string" || !repo.test(pypi)) return null;
  // CodeArtifact's own forms alone (AFK-7733): its host is built from these, and its asset bucket is `assets-<account>-<region>`.
  if (typeof assets !== "string" || !new RegExp(`^assets-[0-9]{12}-${region}$`).test(assets)) return null;
  return { codeartifact: { domain, owner, region, npm, pypi, assets } };
}

/** A CodeArtifact domain's repositories' host, where npm and pip read it. */
export const codeartifactHost = (d: { domain: string; owner: string; region: string }) => `${d.domain}-${d.owner}.d.codeartifact.${d.region}.amazonaws.com`;

/**
 * The base list a cell is sent (AFK-2149): afk's whole list, or, where the
 * cell reads from registries of its own, the list without the public
 * registries those replace, and with its CodeArtifact host, read only, where
 * the gateway puts in the token the cell's agent trades. npm's tarballs come
 * from the domain's own bucket in S3, by a link CodeArtifact signs, so that
 * one bucket's host is read too, inspected with nothing put in.
 */
export function baseListFor(registries: CellRegistries | null | undefined): EgressEntry[] {
  if (!registries) return BASE_LIST;
  const ca = registries.codeartifact;
  return [
    ...BASE_LIST.filter((e) => !PUBLIC_REGISTRIES.has(e.host)),
    { host: codeartifactHost(ca), mode: "inspect", rules: [READS], codeartifact: { domain: ca.domain, owner: ca.owner, region: ca.region } },
    // Inspected, never tunnelled (AFK-7733): a tunnel checks only SNI, so a request inside it could name another bucket.
    readOnly(`${ca.assets}.s3.${ca.region}.amazonaws.com`),
  ];
}

/** The base list as the allow-list card and list_egress show it, for the cell named: a host on 443 bare, on any other port host:port, each once. */
export function baseHostsShown(registries: CellRegistries | null = null): string[] {
  return [...new Set(baseListFor(registries).map((e) => (e.port && e.port !== 443 ? `${e.host}:${e.port}` : e.host)))];
}
