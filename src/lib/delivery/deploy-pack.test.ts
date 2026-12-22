import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PACK_BYTES } from "./delivery-job";
import { JOB_SOURCES, NO_JOB_SCRIPTS, parseJobSources } from "./job-source";

/**
 * A helm target's Job pack carries afk's `deploy/` as `source.tgz`
 * (`applyByJob` in helm.ts), beside the installation repo's own `repo.tgz`,
 * and `pack` refuses the two past PACK_BYTES, counted decoded as the API
 * server counts a ConfigMap (AFK-8641). When afk's `deploy/` grew past
 * what was left, no `hub` release could install, and the hub that would have
 * run a fix was the one it couldn't reach (AFK-7599). So what a Job carries
 * is held here to a share of the limit, and its next growth stops at a
 * landing. Since AFK-11016 a Job carries only the set job-sources.json
 * names for its script, so each set is held here, and `deploy/` whole no
 * longer is: a hub from afk 6e95c5b on packs the sets.
 *
 * The budget, of PACK_BYTES's 1000 KiB, each tarball counted as its gzip
 * bytes, as pack counts it decoded (AFK-8809). What each part protects is
 * that the press of `hub`, `hub-bundle` or `stg-hub-bundle` packs at all:
 * - DEPLOY_SHARE: each set of afk's at most 47% (470 KiB). Reaching it
 *   fails the afk landing that grows it, here, before any release carries
 *   it.
 * - REPO_CAP: afk-deploy's `repo.tgz` at most 500 KiB. Reaching it fails
 *   every afk-deploy landing, the release train's prepares included, until
 *   that repo sheds what no install script reads.
 * - MARGIN: 20 KiB for drift between these readings and git's own pack, which
 *   the test below and check.py hold within 2%: 9.4 KiB of a set and 10 KiB
 *   of `repo.tgz` at their caps.
 * The 10 KiB the three leave of PACK_BYTES is unassigned, so either cap can
 * be raised that far without the other giving way.
 *
 * The split between the two caps follows from how fast each half grows, so
 * that both bind in the same weeks (AFK-11102). On 27 Nov 2026 the hub's
 * set, the largest, packed 177,939 bytes at afk 2cd0138, growing 2.5 to 5.0
 * KB a day over the last seventeen to three days, and `repo.tgz` 197,530 at
 * afk-deploy f655a6e, growing 3.1 to 3.7 KB a day: at the fastest rates the
 * set reaches its cap about 26 Jan 2027 and `repo.tgz` about 20 Feb. Once
 * both bind in the same weeks, moving the line again buys nothing, and what
 * gives room is packing into `repo.tgz` only what each Job reads of
 * afk-deploy, as AFK-11016 did for afk's sets.
 *
 * afk-deploy's `pack` check (pack/check.py, AFK-8634) holds its half to
 * REPO_CAP on every landing there, and reads PACK_BYTES, DEPLOY_SHARE,
 * REPO_CAP and MARGIN from afk's main by pattern, so this file is their one
 * home, and fails where the four no longer fit or no longer read. The last
 * test here holds those lines to the shapes it reads. Installation samples
 * live in `examples/`, outside the pack.
 */
const DEPLOY_SHARE = 0.47;
const REPO_CAP = 500 * 1024;
const MARGIN = 20 * 1024;

const ROOT = path.join(__dirname, "../../..");

/** What a test run leaves in the checkout and git never packs: hub-aws.test.ts runs deploy/hub/openbao's Python. */
const UNTRACKED = new Set([".terraform", "__pycache__", "node_modules"]);

/** Every file and directory under `dir`, in git's tree order: a directory sorts as its name with a trailing slash. `into` says which directories to read. */
function entries(dir: string, rel: string, into: (rel: string) => boolean = () => true): { rel: string; dir: boolean }[] {
  const named = readdirSync(dir, { withFileTypes: true })
    .filter((e) => !UNTRACKED.has(e.name))
    .map((e) => ({ name: e.name, dir: e.isDirectory(), key: e.isDirectory() ? `${e.name}/` : e.name }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return named.flatMap((e) => {
    const r = `${rel}/${e.name}`;
    return e.dir ? [{ rel: `${r}/`, dir: true }, ...(into(`${r}/`) ? entries(path.join(dir, e.name), r, into) : [])] : [{ rel: r, dir: false }];
  });
}

/** A ustar header, octal fields and checksum as git archive writes them. */
function header(name: string, size: number, mode: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  const put = (at: number, len: number, s: string) => h.write(s, at, len, "utf8");
  const octal = (at: number, len: number, n: number) => put(at, len, `${n.toString(8).padStart(len - 1, "0")}\0`);
  put(0, 100, name);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  put(148, 8, "        ");
  put(156, 1, type);
  put(257, 8, "ustar\x0000");
  put(265, 32, "root");
  put(297, 32, "root");
  octal(148, 7, [...h].reduce((n, b) => n + b, 0));
  return h;
}

const padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

/** Whether a path of `deploy/`'s walk is packed with `paths`: one of them, under one, or a directory above one, as git archive writes each directory a path is in. */
const packedWith = (rel: string, paths: string[]) =>
  paths.some((p) => rel === p || rel.startsWith(`${p}/`) || (rel.endsWith("/") && p.startsWith(rel)));

/**
 * The bytes of `paths`, as `git archive --format=tar.gz <commit> <paths>`
 * packs them, read from the checkout: a check's pod holds the tree but no git.
 * Each top directory a path is under is walked in git's tree order, so a set
 * reaching past `deploy/` (the hub's docs/INSTALL.md, AFK-12421) is counted
 * whole. A name past ustar's 100 bytes gets a pax record, as git's do; the
 * global header git writes is one block more.
 */
function packedDeploy(paths: string[]): number {
  const blocks: Buffer[] = [header("pax_global_header", 52, 0o666, "g"), padded(Buffer.alloc(52))];
  const tops = [...new Set(paths.map((p) => p.split("/")[0]))].sort((a, b) => (`${a}/` < `${b}/` ? -1 : 1));
  for (const e of tops.flatMap((top) => [{ rel: `${top}/`, dir: true }, ...entries(path.join(ROOT, top), top, (rel) => packedWith(rel, paths))])) {
    if (!packedWith(e.rel, paths)) continue;
    const file = path.join(ROOT, e.rel);
    const body = e.dir ? Buffer.alloc(0) : readFileSync(file);
    const mode = e.dir ? 0o775 : statSync(file).mode & 0o111 ? 0o775 : 0o664;
    if (Buffer.byteLength(e.rel) > 100) {
      const record = ` path=${e.rel}\n`;
      let len = record.length + 2;
      while (`${len}${record}`.length !== len) len++;
      const pax = Buffer.from(`${len}${record}`);
      blocks.push(header("pax", pax.length, 0o666, "x"), padded(pax));
    }
    blocks.push(header(e.rel.slice(0, 100), body.length, mode, e.dir ? "5" : "0"), padded(body));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 6 }).length;
}

/** What each Job carries of afk, as the checkout's list names it: a script no Job packs (`NO_JOB_SCRIPTS`) fills no ConfigMap. */
const SETS = Object.entries(parseJobSources(readFileSync(path.join(ROOT, JOB_SOURCES), "utf8"))).filter(([script]) => !(script in NO_JOB_SCRIPTS));

describe("afk's deploy/ in a helm target's Job pack (AFK-7599)", () => {
  it("leaves afk-deploy's cap and the margin within PACK_BYTES (AFK-8634)", () => {
    expect(DEPLOY_SHARE * PACK_BYTES + REPO_CAP + MARGIN, "afk's cap on each set, afk-deploy's REPO_CAP and MARGIN must fit PACK_BYTES: change pack/check.py in afk-deploy with them").toBeLessThanOrEqual(PACK_BYTES);
  });

  for (const [script, paths] of SETS) {
    it(`packs ${script}'s set within ${DEPLOY_SHARE * 100}% of PACK_BYTES (AFK-11016)`, () => {
      const size = packedDeploy(paths);
      expect(size, `what ${script}'s Job carries (${paths.join(", ")}) packs ${Math.round(size / 1024)} KiB, past ${Math.round((DEPLOY_SHARE * PACK_BYTES) / 1024)} KiB, which leaves an installation's repo.tgz too little of a ConfigMap: move what no install script reads out of its set`).toBeLessThanOrEqual(DEPLOY_SHARE * PACK_BYTES);
    });
  }

  // In a clone, git is there to say how far the reading above is from what git archive packs.
  it.skipIf(!existsSync(path.join(ROOT, ".git")))("reads within 2% of git archive's own pack of each set", () => {
    for (const [, paths] of SETS) {
      // GIT_DIR, not the checkout as cwd: archive reads only HEAD's tree, so the read map keeps the paths it packs, not the whole repo.
      const git = execFileSync("git", ["archive", "--format=tar.gz", "HEAD", ...paths], { cwd: tmpdir(), env: { ...process.env, GIT_DIR: path.join(ROOT, ".git") }, maxBuffer: 64 * 1024 * 1024 }).length;
      expect(Math.abs(packedDeploy(paths) - git) / git, paths.join(", ")).toBeLessThan(0.02);
    }
  });

  it("keeps the lines afk-deploy's pack check reads in the shapes it reads them (AFK-8809)", () => {
    const job = readFileSync(path.join(__dirname, "delivery-job.ts"), "utf8");
    const test = readFileSync(__filename, "utf8");
    const read = (src: string, pattern: RegExp) => Number(pattern.exec(src)?.[1]);
    expect(read(job, /^export const PACK_BYTES = (\d+) \* 1024;$/m) * 1024, "pack/check.py in afk-deploy reads this line: change it there with it").toBe(PACK_BYTES);
    expect(read(test, /^const DEPLOY_SHARE = ([0-9.]+);$/m)).toBe(DEPLOY_SHARE);
    expect(read(test, /^const REPO_CAP = (\d+) \* 1024;$/m) * 1024).toBe(REPO_CAP);
    expect(read(test, /^const MARGIN = (\d+) \* 1024;$/m) * 1024).toBe(MARGIN);
  });
});
