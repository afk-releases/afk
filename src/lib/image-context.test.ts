import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerfileSources } from "./agent-images/devcontainer";

/**
 * An image whose context is the afk repo and whose dockerignore admits by list (`**`, then `!` each
 * thing it copies) holds only what that list names, so a COPY of a file the list misses fails the
 * release build, as the shell image's did when AFK-3971 copied two more files (AFK-4057).
 */

const ROOT = path.resolve(__dirname, "../..");

/** The dockerignore's patterns, comments and blank lines dropped; a pattern this matcher can't read throws. */
function ignorePatterns(text: string): { exclude: boolean; re: RegExp }[] {
  const out: { exclude: boolean; re: RegExp }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = path.posix.normalize((negated ? line.slice(1) : line).trim()).replace(/^\/+|\/+$/g, "");
    if (/[?[\\]/.test(pattern)) throw new Error(`can't read dockerignore pattern ${JSON.stringify(line)}`);
    const body = pattern
      .split("/")
      .map((seg) => (seg === "**" ? "\u0000" : seg.replace(/[.+^${}()|]/g, "\\$&").replace(/\*/g, "[^/]*")))
      .join("/")
      .replace(/\u0000\/|\/\u0000|\u0000/g, (m) => (m === "\u0000/" ? "(?:.*/)?" : m === "/\u0000" ? "(?:/.*)?" : ".*"));
    out.push({ exclude: !negated, re: new RegExp(`^${body}$`) });
  }
  return out;
}

/** Whether the context keeps a path: the last pattern matching it or a directory above it decides, as Docker's does. */
function admitted(patterns: { exclude: boolean; re: RegExp }[], file: string): boolean {
  const parts = file.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let keep = true;
  for (const p of patterns) if (prefixes.some((prefix) => p.re.test(prefix))) keep = !p.exclude;
  return keep;
}

/** A source and, where it is a directory, every file under it. */
function filesOf(source: string): string[] {
  const full = path.join(ROOT, source);
  if (!statSync(full).isDirectory()) return [source];
  return [source, ...readdirSync(full).filter((n) => n !== "node_modules").flatMap((n) => filesOf(path.posix.join(source, n)))];
}

const images = readdirSync(path.join(ROOT, "images"))
  .filter((name) => existsSync(path.join(ROOT, "images", name, "Dockerfile.dockerignore")))
  .map((name) => ({ name, ignore: readFileSync(path.join(ROOT, "images", name, "Dockerfile.dockerignore"), "utf8") }))
  .filter(({ ignore }) => ignorePatterns(ignore)[0]?.re.source === "^.*$");

describe("an image that admits its context by list admits everything it copies (AFK-4057)", () => {
  it("finds the images that admit by list", () => {
    expect(images.map((i) => i.name)).toEqual(expect.arrayContaining(["builder", "runner", "shell"]));
  });

  for (const { name, ignore } of images) {
    it(`${name}'s dockerignore admits each file its Dockerfile copies from the context`, () => {
      // An ADD of a URL fetches nothing from the context, as the point-release key's of trixie's InRelease doesn't (AFK-9643).
      const text = readFileSync(path.join(ROOT, "images", name, "Dockerfile"), "utf8").replace(/^ADD https:\/\/\S+ \S+$/gm, "");
      const sources = dockerfileSources(text);
      expect(sources, `images/${name}/Dockerfile copies a glob or a variable this test can't check`).not.toBeNull();
      const gone = sources!.filter((s) => !existsSync(path.join(ROOT, s)));
      expect(gone, `images/${name}/Dockerfile copies files that aren't in the repo`).toEqual([]);
      const patterns = ignorePatterns(ignore);
      const dropped = sources!.flatMap(filesOf).filter((file) => !admitted(patterns, file));
      expect(dropped, `images/${name}/Dockerfile.dockerignore doesn't admit these`).toEqual([]);
    });
  }

  it("lets the last matching pattern decide", () => {
    const p = ignorePatterns("**\n!a.ts\na.ts\n!b.ts");
    expect(admitted(p, "a.ts")).toBe(false);
    expect(admitted(p, "b.ts")).toBe(true);
    expect(admitted(p, "c.ts")).toBe(false);
  });

  it("admits what is under a directory a pattern admits", () => {
    const p = ignorePatterns("**\n!src/lib\n!shell-agent");
    expect(admitted(p, "src/lib/deep/x.ts")).toBe(true);
    expect(admitted(p, "shell-agent/agent.mts")).toBe(true);
    expect(admitted(p, "src/app/page.tsx")).toBe(false);
  });

  it("matches * within one directory and ** across them", () => {
    const p = ignorePatterns("**/node_modules\n*.db");
    expect(admitted(p, "a/b/node_modules/x.js")).toBe(false);
    expect(admitted(p, "node_modules/x.js")).toBe(false);
    expect(admitted(p, "x.db")).toBe(false);
    expect(admitted(p, "seed/x.db")).toBe(true);
  });

  it("refuses a pattern it can't read rather than half-read it", () => {
    for (const bad of ["src/?.ts", "!src/[ab].ts", "a\\*b"]) expect(() => ignorePatterns(bad)).toThrow(/can't read/);
  });

  it("fails the shell image's list as it stood before AFK-4057", () => {
    const before = ignorePatterns("**\n!package.json\n!pnpm-lock.yaml\n!shell-agent\n!src/lib/shell-host.ts\n!src/lib/shell-wire.ts\n!src/lib/shell-agent-core.ts");
    expect(["src/lib/remove-tree.ts", "src/lib/work-class.ts", "src/lib/shell-wire.ts"].filter((f) => !admitted(before, f))).toEqual([
      "src/lib/remove-tree.ts",
      "src/lib/work-class.ts",
    ]);
  });
});
