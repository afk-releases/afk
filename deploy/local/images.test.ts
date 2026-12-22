import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// deploy/local/images.sh itself (AFK-8549), where up.fixture.ts's sandbox
// stands a stub in for it: run from a scratch copy of deploy/local beside
// stand-ins for docker and git, which record every call. A build writes the OCI layout's index,
// whose digest names the image it holds.
const LOCAL = __dirname;

function exe(file: string, body: string) {
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// `newBuildx` is a buildx of 0.17 or later, whose prune names its cap --max-used-space.
// `published` makes it a checkout of afk-releases/afk (AFK-12421): HEAD's Published-from: trailer names that afk commit.
function sandbox(opts: { buildFails?: boolean; newBuildx?: boolean; published?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-images-"));
  const local = path.join(dir, "deploy", "local");
  mkdirSync(local, { recursive: true });
  for (const f of ["images.sh", "published.sh"]) cpSync(path.join(LOCAL, f), path.join(local, f));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const calls = path.join(dir, "calls");
  const log = `echo "$(basename "$0") $*" >> "${calls}"`;
  exe(path.join(bin, "docker"), `${log}
case "$1 $2" in
  "buildx inspect") [ -f "${dir}/builder" ] || exit 1 ;;
  "buildx create") touch "${dir}/builder" ;;
  "buildx prune") [ "$3" = --help ] && echo "      --keep-storage bytes   Amount of disk space to keep for cache"${opts.newBuildx ? ` && echo "      --max-used-space bytes   Maximum amount of disk space allowed to keep for cache"` : ""} ;;
  "buildx build")
    ${opts.buildFails ? "exit 1" : ""}
    dest=$(printf '%s\\n' "$@" | sed -n 's/^type=oci,dest=\\([^,]*\\),.*/\\1/p')
    name=$(printf '%s\\n' "$@" | sed -n 's/^type=oci,.*,name=afk\\/\\([a-z]*\\):.*/\\1/p')
    mkdir -p "$dest" && echo "{\\"manifests\\":[{\\"digest\\":\\"sha256:$name\\"}]}" > "$dest/index.json" ;;
esac
exit 0`);
  exe(path.join(bin, "git"), `${log}
case "$*" in
  *"rev-parse HEAD") echo 0123456789abcdef0123456789abcdef01234567 ;;
  *"trailers:key=Published-from"*) ${opts.published ? `echo ${opts.published}` : "echo"} ;;
  *archive*) tar -c -f - -C "${dir}" --files-from /dev/null ;;
esac`);
  return { dir, local, calls };
}

function run(sb: { dir: string; local: string }, args: string[] = [], env: Record<string, string> = {}) {
  // No AFK_PROXY and no AFK_CA_BUNDLE: the default, a machine on no company's proxy.
  const r = spawnSync("bash", [path.join(sb.local, "images.sh"), ...args], {
    cwd: sb.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const calls = (sb: { calls: string }) => (existsSync(sb.calls) ? readFileSync(sb.calls, "utf8").trim().split("\n") : []);

describe("deploy/local/images.sh", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("with no AFK_PROXY and no AFK_CA_BUNDLE, runs past its builder's stamp to its builds, and writes images.env", () => {
    const sb = sandbox();
    dir = sb.dir;
    const r = run(sb);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("docker buildx build")).map((c) => c.match(/name=(\S+)/)?.[1])).toEqual([
      "afk/hub:0123456789ab",
      "afk/runner:0123456789ab",
      "afk/default:0123456789ab",
      "afk/shell:0123456789ab",
      "afk/agent:0123456789ab",
    ]);
    expect(readFileSync(path.join(sb.local, ".state", "builder.stamp"), "utf8")).toBe("||");
    expect(readFileSync(path.join(sb.local, ".state", "images.env"), "utf8")).toBe(
      "HUB_DIGEST=sha256:hub\nSHELL_DIGEST=sha256:shell\nRUNNER=afk/runner:0123456789ab\nTOOLCHAIN=afk/default:0123456789ab\nAGENT_IMAGE=afk/agent:0123456789ab@sha256:agent\nCHART_TGZ=\n",
    );
  });

  it("leaves Next's type check out of the hub's build alone, whatever the caller's environment (AFK-12354)", () => {
    const sb = sandbox();
    dir = sb.dir;
    const envs: Record<string, string>[] = [{}, { AFK_BUILD_SKIP_TYPES: "" }, { AFK_BUILD_SKIP_TYPES: "0" }];
    for (const env of envs) {
      rmSync(sb.calls, { force: true });
      rmSync(path.join(sb.local, ".state", "images"), { recursive: true, force: true });
      const r = run(sb, [], env);
      expect(r.status, r.out).toBe(0);
      const builds = calls(sb).filter((c) => c.startsWith("docker buildx build"));
      expect(builds).toHaveLength(5);
      expect(builds.filter((c) => c.includes("AFK_BUILD_SKIP_TYPES")).map((c) => c.match(/name=(\S+)/)?.[1])).toEqual(["afk/hub:0123456789ab"]);
      expect(builds.find((c) => c.includes("name=afk/hub:"))).toContain("--build-arg AFK_BUILD_SKIP_TYPES=1 ");
    }
  });

  it("labels each of its five builds with the commit, so each commit's image has a digest of its own (AFK-12381)", () => {
    const sb = sandbox();
    dir = sb.dir;
    const r = run(sb);
    expect(r.status, r.out).toBe(0);
    const builds = calls(sb).filter((c) => c.startsWith("docker buildx build"));
    expect(builds).toHaveLength(5);
    for (const b of builds) expect(b).toContain(" --label org.opencontainers.image.revision=0123456789abcdef0123456789abcdef01234567 ");
  });

  // A person's terminal in the sample (AFK-8591): the shell image, from the
  // tree's root as deploy/cell/platform-images.sh builds it, for this machine.
  it("builds the shell image from the tree's root for this machine's platform, on every run", () => {
    const sb = sandbox();
    dir = sb.dir;
    expect(run(sb).status).toBe(0);
    const shell = calls(sb).find((c) => c.includes("name=afk/shell:"));
    const platform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
    expect(shell).toContain(`--platform ${platform}`);
    expect(shell).toMatch(/-f \S+\/src-0123456789ab\/images\/shell\/Dockerfile /);
    expect(shell).toMatch(/\/src-0123456789ab\/\.$/);
  });

  it("builds a sample made before the shell image's, at the same commit, the shell image alone", () => {
    const sb = sandbox();
    dir = sb.dir;
    expect(run(sb).status).toBe(0);
    rmSync(path.join(sb.local, ".state", "images", "shell-0123456789ab"), { recursive: true });
    rmSync(sb.calls);
    const r = run(sb);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("docker buildx build")).map((c) => c.match(/name=(\S+)/)?.[1])).toEqual(["afk/shell:0123456789ab"]);
    expect(readFileSync(path.join(sb.local, ".state", "images.env"), "utf8")).toContain("SHELL_DIGEST=sha256:shell\n");
  });

  it("push copies the shell image and the agent's into the hub's Zot beside the others", () => {
    const sb = sandbox();
    dir = sb.dir;
    const zot = path.join(sb.local, "..", "cell", "zot-copy.py");
    mkdirSync(path.dirname(zot), { recursive: true });
    writeFileSync(zot, `import sys\nopen("${sb.calls}", "a").write(" ".join(["zot-copy.py", *sys.argv[1:]]) + "\\n")\n`);
    expect(run(sb, ["push"]).status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("zot-copy.py")).map((c) => c.split(" ")[3])).toEqual(["afk/hub", "afk/runner", "afk/default", "afk/shell", "afk/agent"]);
  });

  // The builder's cache and .state/images (AFK-10028).
  it("keeps the builder's cache to 20 GiB after its builds, by the flag the buildx takes", () => {
    for (const newBuildx of [false, true]) {
      const sb = sandbox({ newBuildx });
      dir = sb.dir;
      const r = run(sb);
      expect(r.status, r.out).toBe(0);
      const made = calls(sb);
      const prune = made.filter((c) => c.startsWith("docker buildx prune --builder"));
      expect(prune).toEqual([`docker buildx prune --builder afk-local --all --force ${newBuildx ? "--max-used-space" : "--keep-storage"} 20gb`]);
      expect(made.indexOf(prune[0])).toBeGreaterThan(made.findLastIndex((c) => c.startsWith("docker buildx build")));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps a builder made before at AFK_LOCAL_BUILD_CACHE_GIB, with nothing to build, and refuses a cap that isn't whole GiB", () => {
    const sb = sandbox();
    dir = sb.dir;
    expect(run(sb).status).toBe(0);
    rmSync(sb.calls);
    const r = run(sb, [], { AFK_LOCAL_BUILD_CACHE_GIB: "8" });
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("docker buildx build"))).toEqual([]);
    expect(calls(sb)).toContain("docker buildx prune --builder afk-local --all --force --keep-storage 8gb");
    const bad = run(sb, [], { AFK_LOCAL_BUILD_CACHE_GIB: "8G" });
    expect(bad.status).toBe(1);
    expect(bad.out).toContain("AFK_LOCAL_BUILD_CACHE_GIB is a whole number of GiB: not 8G");
  });

  it("keeps only this commit's layouts in .state/images, and no source tree left by a run that stopped", () => {
    const sb = sandbox();
    dir = sb.dir;
    const images = path.join(sb.local, ".state", "images");
    for (const d of ["hub-aaaaaaaaaaaa", "runner-aaaaaaaaaaaa", "default-aaaaaaaaaaaa", "shell-aaaaaaaaaaaa", "hub-0123456789ab.tmp"]) mkdirSync(path.join(images, d), { recursive: true });
    mkdirSync(path.join(sb.local, ".state", "src-aaaaaaaaaaaa"), { recursive: true });
    const r = run(sb);
    expect(r.status, r.out).toBe(0);
    expect(readdirSync(images).sort()).toEqual(["agent-0123456789ab", "default-0123456789ab", "hub-0123456789ab", "runner-0123456789ab", "shell-0123456789ab"]);
    expect(readdirSync(path.join(sb.local, ".state")).filter((f) => f.startsWith("src-"))).toEqual([]);
  });

  it("leaves the last commit's layouts where this commit's builds fail", () => {
    const sb = sandbox({ buildFails: true });
    dir = sb.dir;
    const old = path.join(sb.local, ".state", "images", "hub-aaaaaaaaaaaa");
    mkdirSync(old, { recursive: true });
    expect(run(sb).status).toBe(1);
    expect(existsSync(old)).toBe(true);
    expect(calls(sb).filter((c) => c.startsWith("docker buildx prune --builder"))).toEqual([]);
  });

  it("prints the line and the command where one fails", () => {
    const sb = sandbox({ buildFails: true });
    dir = sb.dir;
    const r = run(sb);
    expect(r.status).toBe(1);
    const line = readFileSync(path.join(sb.local, "images.sh"), "utf8").split("\n").findIndex((l) => l.trimStart().startsWith("docker buildx build")) + 1;
    expect(r.out).toMatch(new RegExp(`✗ images\\.sh:${line}: docker buildx build `));
  });

  // A kind copy's pod (AFK-6948): the images the cell built at the commit,
  // fetched from the pod's registry, and nothing built.
  it("with AFK_LOCAL_IMAGES_FROM, fetches each image at the commit's tag for this machine, builds nothing, and writes images.env", () => {
    const sb = sandbox();
    dir = sb.dir;
    writeFileSync(
      path.join(sb.local, "images-fetch.py"),
      `import os, sys\nopen("${sb.calls}", "a").write(" ".join(["images-fetch.py", *sys.argv[1:]]) + "\\n")\nos.makedirs(sys.argv[5])\nopen(os.path.join(sys.argv[5], "index.json"), "w").write('{"manifests":[{"digest":"sha256:%s"}]}' % sys.argv[2].split("/")[1])\n`,
    );
    const platform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
    const r = run(sb, [], { AFK_LOCAL_IMAGES_FROM: "127.0.0.1:443" });
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("images-fetch.py")).map((c) => c.split(" ").slice(1, 5).join(" "))).toEqual(
      ["afk/hub", "afk/runner", "afk/default", "afk/shell", "afk/agent"].map((repo) => `127.0.0.1:443 ${repo} 0123456789ab ${platform}`),
    );
    expect(calls(sb).filter((c) => c.startsWith("docker") || c.includes("archive"))).toEqual([]);
    expect(readFileSync(path.join(sb.local, ".state", "images.env"), "utf8")).toBe(
      "HUB_DIGEST=sha256:hub\nSHELL_DIGEST=sha256:shell\nRUNNER=afk/runner:0123456789ab\nTOOLCHAIN=afk/default:0123456789ab\nAGENT_IMAGE=afk/agent:0123456789ab@sha256:agent\nCHART_TGZ=\n",
    );
    // Fetched once: a rerun at the same commit reads the layouts it wrote.
    rmSync(sb.calls);
    expect(run(sb, [], { AFK_LOCAL_IMAGES_FROM: "127.0.0.1:443" }).status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("images-fetch.py"))).toEqual([]);
  });

  // A kind copy is handed only the other four (AFK-7337): the agent's image is built from cell-agent/ alone.
  it("with AFK_LOCAL_IMAGES_FROM, builds the agent's image where the registry doesn't hand it, and fetches the rest", () => {
    const sb = sandbox();
    dir = sb.dir;
    writeFileSync(
      path.join(sb.local, "images-fetch.py"),
      `import os, sys\nopen("${sb.calls}", "a").write(" ".join(["images-fetch.py", *sys.argv[1:]]) + "\\n")\nif sys.argv[2] == "afk/agent": sys.exit("afk/agent:0123456789ab isn't there")\nos.makedirs(sys.argv[5])\nopen(os.path.join(sys.argv[5], "index.json"), "w").write('{"manifests":[{"digest":"sha256:%s"}]}' % sys.argv[2].split("/")[1])\n`,
    );
    const r = run(sb, [], { AFK_LOCAL_IMAGES_FROM: "127.0.0.1:443" });
    expect(r.status, r.out).toBe(0);
    const built = calls(sb).filter((c) => c.startsWith("docker buildx build"));
    expect(built.map((c) => c.match(/name=(\S+)/)?.[1])).toEqual(["afk/agent:0123456789ab"]);
    expect(r.out).toContain("afk/agent:0123456789ab isn't handed (afk/agent:0123456789ab isn't there), so it is built");
    expect(built[0]).toMatch(/-f \S+\/src-0123456789ab\/cell-agent\/Dockerfile .*\/src-0123456789ab\/cell-agent$/);
    expect(built[0]).toContain(" --label org.opencontainers.image.revision=0123456789abcdef0123456789abcdef01234567 ");
    expect(readFileSync(path.join(sb.local, ".state", "images.env"), "utf8")).toContain("AGENT_IMAGE=afk/agent:0123456789ab@sha256:agent\n");
  });
  // A checkout of afk-releases/afk (AFK-12421): the version afk published at
  // the commit HEAD mirrors, pulled and checked by images-fetch.py release,
  // and nothing built. The stand-in writes what the real one does.
  const AFK_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";
  const releaseFetch = (calls: string, fails = false) =>
    `import os, sys\nopen("${calls}", "a").write(" ".join(["images-fetch.py", *sys.argv[1:]]) + "\\n")\n` +
    (fails ? `sys.exit("✗ refused, before anything ran: hub: afk-releases/afk/hub@sha256:aa carries no signature by afk's release key that names it")\n` : "") +
    `out = sys.argv[5]\nfor d in ["hub-fedcba987654", "runner-fedcba987654", "default-fedcba987654", "shell-fedcba987654", "agent-0a9e00000000"]:\n` +
    `    os.makedirs(os.path.join(out, d), exist_ok=True)\n` +
    `    open(os.path.join(out, d, "index.json"), "w").write('{"manifests":[{"digest":"sha256:%s"}]}' % d.split("-")[0])\n` +
    `open(os.path.join(out, "afk-cell-0.3.9.tgz"), "w").write("chart")\n` +
    `open(os.path.join(out, "release.env"), "w").write("RELEASE_COMMIT=${"fedcba9876543210fedcba9876543210fedcba98"}\\nRELEASE_SHORT=fedcba987654\\nAGENT_TAG=0a9e00000000\\nCHART_TGZ=%s\\n" % os.path.join(out, "afk-cell-0.3.9.tgz"))\n`;

  it("in a checkout of afk-releases/afk, pulls the version afk published at the commit HEAD mirrors, builds nothing, and names its chart", () => {
    const sb = sandbox({ published: AFK_COMMIT });
    dir = sb.dir;
    writeFileSync(path.join(sb.local, "images-fetch.py"), releaseFetch(sb.calls));
    const platform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
    const r = run(sb);
    expect(r.status, r.out).toBe(0);
    const out = path.join(sb.local, ".state", "images");
    expect({
      fetched: calls(sb).filter((c) => c.startsWith("images-fetch.py")),
      built: calls(sb).filter((c) => c.startsWith("docker") || c.includes("archive")),
    }).toEqual({
      fetched: [`images-fetch.py release ghcr.io/afk-releases/afk ${AFK_COMMIT} ${platform} ${out} ${path.join(sb.dir, "docs", "INSTALL.md")}`],
      built: [],
    });
    expect(readFileSync(path.join(sb.local, ".state", "images.env"), "utf8")).toBe(
      `HUB_DIGEST=sha256:hub\nSHELL_DIGEST=sha256:shell\nRUNNER=afk/runner:fedcba987654\nTOOLCHAIN=afk/default:fedcba987654\nAGENT_IMAGE=afk/agent:0a9e00000000@sha256:agent\nCHART_TGZ=${out}/afk-cell-0.3.9.tgz\n`,
    );
    // The agent's layout and the chart outlive the prune of other commits' layouts.
    expect(readdirSync(out).sort()).toEqual(["afk-cell-0.3.9.tgz", "agent-0a9e00000000", "default-fedcba987654", "hub-fedcba987654", "release.env", "runner-fedcba987654", "shell-fedcba987654"]);
    // push copies each at the afk commit, and the agent at the tag its chart names.
    rmSync(sb.calls);
    const zot = path.join(sb.local, "..", "cell", "zot-copy.py");
    mkdirSync(path.dirname(zot), { recursive: true });
    writeFileSync(zot, `import sys\nopen("${sb.calls}", "a").write(" ".join(["zot-copy.py", *sys.argv[1:]]) + "\\n")\n`);
    expect(run(sb, ["push"]).status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("zot-copy.py")).map((c) => c.split(" ").slice(1, 5).join(" "))).toEqual([
      ...["hub", "runner", "default", "shell"].map((n) => `layout:${out}/${n}-fedcba987654 afk afk/${n} fedcba987654`),
      `layout:${out}/agent-0a9e00000000 afk afk/agent 0a9e00000000`,
    ]);
  });

  it("pulls from the registry AFK_LOCAL_RELEASES_FROM names, and stops, writing no images.env, where the pull refuses", () => {
    const sb = sandbox({ published: AFK_COMMIT });
    dir = sb.dir;
    writeFileSync(path.join(sb.local, "images-fetch.py"), releaseFetch(sb.calls, true));
    const r = run(sb, [], { AFK_LOCAL_RELEASES_FROM: "127.0.0.1:5000/mirror/afk" });
    expect({
      failed: r.status !== 0,
      out: r.out,
      fetched: calls(sb).find((c) => c.startsWith("images-fetch.py")),
      env: existsSync(path.join(sb.local, ".state", "images.env")),
      built: calls(sb).filter((c) => c.startsWith("docker")),
    }).toMatchObject({
      failed: true,
      out: expect.stringContaining("✗ refused, before anything ran: hub: afk-releases/afk/hub@sha256:aa carries no signature"),
      fetched: expect.stringMatching(/^images-fetch.py release 127\.0\.0\.1:5000\/mirror\/afk /),
      env: false,
      built: [],
    });
  });

  it("in a checkout of afk-releases/afk, AFK_LOCAL_IMAGES_FROM still fetches the commit's own images", () => {
    const sb = sandbox({ published: AFK_COMMIT });
    dir = sb.dir;
    writeFileSync(
      path.join(sb.local, "images-fetch.py"),
      `import os, sys\nopen("${sb.calls}", "a").write(" ".join(["images-fetch.py", *sys.argv[1:]]) + "\\n")\nos.makedirs(sys.argv[5])\nopen(os.path.join(sys.argv[5], "index.json"), "w").write('{"manifests":[{"digest":"sha256:%s"}]}' % sys.argv[2].split("/")[1])\n`,
    );
    expect(run(sb, [], { AFK_LOCAL_IMAGES_FROM: "127.0.0.1:443" }).status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("images-fetch.py")).map((c) => c.split(" ")[1])).toEqual(Array(5).fill("127.0.0.1:443"));
  });
});

// published.sh with git itself (AFK-12421): only a Published-from: trailer
// makes a checkout one of afk-releases/afk, so the client's checkout of
// afk's private repo, whose commit bodies may name the trailer, still builds.
describe("deploy/local/published.sh", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const SHA = "fedcba9876543210fedcba9876543210fedcba98";

  function repoWith(message: string): string {
    dir = mkdtempSync(path.join(tmpdir(), "afk-published-"));
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", message);
    return dir;
  }
  const from = (repo: string) => spawnSync("bash", ["-c", `. "${path.join(LOCAL, "published.sh")}"; published_from "$1"`, "-", repo], { cwd: repo, encoding: "utf8" }).stdout;

  it("prints the afk commit a public commit's trailer names, the root commit's too", () => {
    expect(from(repoWith(`The kube check runs two test files at once (AFK-1)\n\nA body.\n\nPublished-from: ${SHA}\n`))).toBe(`${SHA}\n`);
    expect(from(repoWith(`afk, published from one clean root\n\nIts tree is afk's main.\n\nPublished-from: ${SHA}\n`))).toBe(`${SHA}\n`);
  });

  it("prints nothing for a private commit whose body names the trailer outside its trailers, or a short sha", () => {
    expect(from(repoWith(`up.sh reads the trailer (AFK-12421)\n\nA public HEAD carries\nPublished-from: ${SHA}\nin its last paragraph.\n\nThe rest of the body.\n`))).toBe("");
    expect(from(repoWith(`A public commit\n\nPublished-from: ${SHA.slice(0, 12)}\n`))).toBe("");
    expect(from(repoWith("A commit with no trailer"))).toBe("");
  });
});
