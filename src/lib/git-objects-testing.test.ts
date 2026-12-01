import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { branchTip, commitFiles, initRepo, SESSION_AUTHOR, writeCommit } from "./git-objects-testing";

/**
 * The in-process writer (AFK-9478) against git itself, once (rule 5.3): for
 * each shape the fixtures write, the same files, identity, dates and message
 * bytes give git's own commit id, and git reads the writer's repo clean.
 */
const git = (cwd: string, args: string[], env: Record<string, string> = {}, input?: string) =>
  execFileSync("git", args, { cwd, encoding: "utf8", input, env: { ...process.env, ...env } }).trim();

const AT = 1_790_000_000;
const dated = (at: number) => ({ GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${at} +0000` });
const AUTHOR = ["-c", `user.name=${SESSION_AUTHOR.name}`, "-c", `user.email=${SESSION_AUTHOR.email}`];

/** A commit by `git add` and `git commit -m`, as the fixtures made them before. */
function gitCommit(dir: string, files: Record<string, string>, message: string, at: number): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  git(dir, ["add", "--", ...Object.keys(files)]);
  git(dir, [...AUTHOR, "commit", "-qm", message], dated(at));
  return git(dir, ["rev-parse", "HEAD"]);
}

/** A commit by `git fast-import` on main, as proposed-deliveries.test.ts's land() made them before: its message as given. */
function fastImport(dir: string, files: Record<string, string>, message: string, at: number): string {
  const data = (t: string) => `data ${Buffer.byteLength(t)}\n${t}\n`;
  const marks = path.join(dir, ".git", "marks");
  const changes = Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`).join("");
  git(dir, ["fast-import", "--quiet", `--export-marks=${marks}`], {}, `commit refs/heads/main\nmark :1\ncommitter session <s@afk.invalid> ${at} +0000\n${data(message)}from refs/heads/main^0\n${changes}\n`);
  return git(dir, ["rev-parse", "main"]);
}

function pair() {
  const root = mkdtempSync(path.join(tmpdir(), "afk-git-objects-"));
  const real = path.join(root, "real");
  const mine = path.join(root, "mine");
  mkdirSync(real);
  git(real, ["init", "-q", "-b", "main", "--ref-format=files"]);
  initRepo(mine);
  return { root, real, mine };
}

describe("commits written in process", () => {
  it("are git's own: a first commit, a change on its parent, several nested files at once, and a message without git's newline", () => {
    const { real, mine } = pair();
    const shapes: { files: Record<string, string>; message: string; fast?: boolean }[] = [
      // delivery-testing.ts's worlds: one file under a directory, then a change to it.
      { files: { "aws/main.tf": 'resource "aws_s3_bucket" "logs" {\n  bucket = "afk-logs"\n}\n' }, message: "A bucket" },
      { files: { "aws/main.tf": 'resource "aws_s3_bucket" "logs" {\n  bucket = "afk-logs-2"\n}\n' }, message: "Change the bucket" },
      // Files deeper, beside, and named so that a directory's sort as "name/" counts.
      { files: { "deploy/terraform/main.tf": "# the hub\n", "deploy/terraform/job/spec.json": "{}\n", "deploy-notes": "x", "deploy.txt": "y", "src/app.ts": "// app" }, message: "several" },
      { files: { "a/b/c/d.txt": "" }, message: "an empty file, deep" },
      // proposed-deliveries.test.ts's land(), last, since git's index doesn't follow it: fast-import, its message stored as given, no trailing newline.
      { files: { "deploy/terraform/main.tf": "# root, changed", "afk.commit": "0123\n" }, message: "deploy/terraform/main.tf, afk.commit", fast: true },
    ];
    shapes.forEach((s, i) => {
      const at = AT + i;
      const theirs = s.fast ? fastImport(real, s.files, s.message, at) : gitCommit(real, s.files, s.message, at);
      const ours = writeCommit(path.join(mine, ".git"), { files: s.files, message: s.fast ? s.message : `${s.message}\n`, at, branch: "main" });
      expect(ours, s.message).toBe(theirs);
    });
    expect(branchTip(path.join(mine, ".git"))).toBe(git(real, ["rev-parse", "main"]));
    expect(git(mine, ["fsck", "--strict", "--no-dangling"])).toBe("");
    expect(git(mine, ["rev-parse", "HEAD"])).toBe(git(real, ["rev-parse", "HEAD"]));
  });

  it("are git's own as a bare repo's empty commits, on main and on a nested branch off a parent given (AFK-11633)", () => {
    // deploy-copy-release.test.ts's remote: commits with no files over main's tree, and a Do's branch, s/<ref>/<branch>, off main.
    const root = mkdtempSync(path.join(tmpdir(), "afk-git-objects-bare-"));
    const real = path.join(root, "real.git");
    const mine = path.join(root, "mine.git");
    mkdirSync(real);
    git(real, ["init", "-q", "--bare", "-b", "main", "--ref-format=files"]);
    initRepo(mine, { bare: true });
    const tree = (files: Record<string, string>) => git(real, ["mktree"], {}, Object.entries(files).map(([f, t]) => `100644 blob ${git(real, ["hash-object", "-w", "--stdin"], {}, t)}\t${f}`).join("\n") + "\n");
    const gitCommitTree = (t: string, parent: string | null, message: string, at: number) =>
      git(real, [...AUTHOR, "commit-tree", t, ...(parent ? ["-p", parent] : []), "-m", message], dated(at));
    const first = gitCommitTree(tree({ "environment.yaml": "copy: {}\n" }), null, "first", AT);
    expect(writeCommit(mine, { files: { "environment.yaml": "copy: {}\n" }, message: "first\n", parent: null, at: AT, branch: "main" })).toBe(first);
    const kept = git(real, ["rev-parse", `${first}^{tree}`]);
    const next = gitCommitTree(kept, first, "next", AT + 1);
    expect(writeCommit(mine, { files: {}, message: "next\n", at: AT + 1, branch: "main" })).toBe(next);
    const branch = gitCommitTree(kept, next, "branch", AT + 2);
    git(real, ["update-ref", "refs/heads/s/afk-1/b1", branch]);
    expect(writeCommit(mine, { files: {}, message: "branch\n", parent: next, at: AT + 2, branch: "s/afk-1/b1" })).toBe(branch);
    expect(branchTip(mine)).toBe(next);
    expect(git(mine, ["rev-parse", "refs/heads/s/afk-1/b1"])).toBe(git(real, ["rev-parse", "refs/heads/s/afk-1/b1"]));
    expect(git(mine, ["fsck", "--strict", "--no-dangling"])).toBe("");
  });

  it("write the work tree as commitFiles' checkout, and a bare mirror reads them through its alternates", () => {
    const { root, mine } = pair();
    const tip = commitFiles(mine, { "aws/main.tf": "a\n" }, "A bucket");
    expect(git(mine, ["show", `${tip}:aws/main.tf`])).toBe("a");
    expect(git(mine, ["log", "-1", "--format=%an <%ae>%n%B"])).toBe("session <s@afk.invalid>\nA bucket");
    const bare = path.join(root, "mirror.git");
    initRepo(bare, { bare: true, alternates: path.join(mine, ".git", "objects") });
    writeFileSync(path.join(bare, "refs", "heads", "main"), `${tip}\n`);
    expect(git(bare, ["rev-parse", "HEAD"])).toBe(tip);
    expect(git(bare, ["fsck", "--strict", "--no-dangling"])).toBe("");
  });
});
