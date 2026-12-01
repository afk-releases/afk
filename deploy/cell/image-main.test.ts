import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// How deploy/hub/image.sh and deploy/cell/platform-images.sh read main
// (AFK-9369): AFK_REMOTE where set, else refs/afk/main, else origin's main, in
// the afk checkout the script came from, whatever directory it is run in. Each
// runs from an installation's root against a stand-in afk whose build steps
// (docker, build.sh) print what they were asked to build and stop the script.
const SCRIPTS = {
  hub: { file: "deploy/hub/image.sh", dir: "hub", built: (sha: string) => `AFK_BUILD_VERSION=${sha.slice(0, 12)}` },
  cell: { file: "deploy/cell/platform-images.sh", dir: "cells/example", built: (sha: string) => `afk/runner:${sha.slice(0, 12)}` },
} as const;
const AFK = path.join(__dirname, "..", "..");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@app.localhost",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@app.localhost",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
  }).trim();

function stub(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// A git of record whose main has two commits carrying both scripts, an
// installation root of its own beside it, and a stand-in docker on PATH.
function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-image-main-"));
  dirs.push(dir);
  const record = path.join(dir, "record");
  mkdirSync(record);
  git(record, "init", "-q");
  for (const s of Object.values(SCRIPTS)) {
    mkdirSync(path.join(record, path.dirname(s.file)), { recursive: true });
    copyFileSync(path.join(AFK, s.file), path.join(record, s.file));
  }
  stub(path.join(record, "deploy/cell/build.sh"), 'echo "build $*" >&2; exit 3');
  git(record, "add", "-A");
  git(record, "commit", "-qm", "one");
  writeFileSync(path.join(record, "two"), "2\n");
  git(record, "add", "-A");
  git(record, "commit", "-qm", "two");
  const root = path.join(dir, "installation");
  mkdirSync(path.join(root, "hub"), { recursive: true });
  mkdirSync(path.join(root, "cells/example/hub"), { recursive: true });
  writeFileSync(path.join(root, "hub/hub.env"), "AFK_KUBE_CONTEXT=example-hub\n");
  writeFileSync(path.join(root, "cells/example/hub/hub.env"), "AFK_KUBE_CONTEXT=example-hub\n");
  writeFileSync(path.join(root, "cells/example/cell.env"), "HUB=hub\nCELL_NAME=example\nCELL_KUBE_CONTEXT=example-cell\n");
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "the installation's own main");
  stub(path.join(dir, "bin/docker"), 'echo "docker $*" >&2; exit 3');
  return { dir, record, root, main: git(record, "rev-parse", "HEAD"), parent: git(record, "rev-parse", "HEAD~1") };
}

function run(w: ReturnType<typeof world>, checkout: string, script: keyof typeof SCRIPTS, args: string[] = [], env: Record<string, string> = {}) {
  const s = SCRIPTS[script];
  const r = spawnSync("bash", [path.join(checkout, s.file), s.dir, ...args], {
    cwd: w.root,
    env: { ...process.env, ...GIT_ENV, AFK_REMOTE: "", PATH: `${w.dir}/bin:${process.env.PATH}`, ...env },
    encoding: "utf8",
  });
  return { status: r.status, stderr: r.stderr };
}

describe.each(Object.keys(SCRIPTS) as (keyof typeof SCRIPTS)[])("%s's image script reads main", (script) => {
  const built = SCRIPTS[script].built;

  it("at origin in a clone of the git of record, run from the installation's root", () => {
    const w = world();
    const clone = path.join(w.dir, "afk");
    git(w.dir, "clone", "-q", w.record, clone);
    git(w.record, "commit", "-q", "--allow-empty", "-m", "three");
    const main = git(w.record, "rev-parse", "HEAD");
    const r = run(w, clone, script);
    expect(r.stderr).toContain(built(main));
    expect(r.stderr).not.toContain("isn't on");
  });

  it("at refs/afk/main in a hub terminal's checkout, which has no origin", () => {
    const w = world();
    const term = path.join(w.dir, "term");
    git(w.dir, "clone", "-q", w.record, term);
    git(term, "remote", "remove", "origin");
    git(term, "update-ref", "refs/afk/main", w.parent);
    expect(run(w, term, script).stderr).toContain(built(w.parent));
    const later = run(w, term, script, [w.main]);
    expect(later.status).toBe(1);
    expect(later.stderr).toContain(`${w.main} isn't on main as afk last sent it (refs/afk/main)`);
  });

  it("at AFK_REMOTE where it is set, over the checkout's own record", () => {
    const w = world();
    const term = path.join(w.dir, "term");
    git(w.dir, "clone", "-q", w.record, term);
    git(term, "remote", "remove", "origin");
    git(term, "update-ref", "refs/afk/main", w.parent);
    expect(run(w, term, script, [], { AFK_REMOTE: w.record }).stderr).toContain(built(w.main));
  });

  it("and builds a commit named on main, refusing one off it", () => {
    const w = world();
    const clone = path.join(w.dir, "afk");
    git(w.dir, "clone", "-q", w.record, clone);
    expect(run(w, clone, script, [w.parent]).stderr).toContain(built(w.parent));
    git(clone, "commit", "-q", "--allow-empty", "-m", "not landed");
    const off = git(clone, "rev-parse", "HEAD");
    const r = run(w, clone, script, [off]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${off} isn't on main at origin`);
  });
});
