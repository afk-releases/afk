import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const AGENT = "shell-agent/agent.mts";
const DOCKERFILE = "images/shell/Dockerfile";
const HOME = "/opt/afk-shell";

/** Every repo file the agent reaches through relative imports, itself included. */
function importGraph(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(path.join(ROOT, file), "utf8");
    for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      walk(path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])));
    }
  };
  walk(entry);
  return [...seen].sort();
}

/** Where each repo file a COPY from the build context lands in the image. */
function copied(dockerfile: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of dockerfile.split("\n")) {
    const words = line.trim().split(/\s+/);
    if (words[0] !== "COPY" || words.some((w) => w.startsWith("--from"))) continue;
    const args = words.slice(1).filter((w) => !w.startsWith("--"));
    const dest = args.pop()!;
    for (const src of args) out.set(src, dest.endsWith("/") ? dest + path.posix.basename(src) : dest);
  }
  return out;
}

describe("the shell image carries its agent's imports (AFK-3971)", () => {
  it("walks the agent's relative imports through the files it imports", () => {
    const graph = importGraph(AGENT);
    expect(graph).toEqual(expect.arrayContaining([AGENT, "src/lib/shell-agent-core.ts", "src/lib/remove-tree.ts", "src/lib/work-class.ts"]));
    for (const file of graph) expect(existsSync(path.join(ROOT, file)), file).toBe(true);
  });

  it("copies each of them to the same place under the agent's home", () => {
    const copies = copied(readFileSync(path.join(ROOT, DOCKERFILE), "utf8"));
    const missing = importGraph(AGENT).filter((file) => copies.get(file) !== `${HOME}/${file}`);
    expect(missing, `${DOCKERFILE} lacks a COPY for these`).toEqual([]);
  });

  it("copies the kube sign-in helper onto the path, executable, from a file the build context lets in (AFK-4805)", () => {
    const dockerfile = readFileSync(path.join(ROOT, DOCKERFILE), "utf8");
    expect(copied(dockerfile).get("images/shell/afk-kube-signin")).toBe("/usr/local/bin/afk-kube-signin");
    expect(dockerfile).toMatch(/^COPY --chmod=755 images\/shell\/afk-kube-signin /m);
    expect(statSync(path.join(ROOT, "images/shell/afk-kube-signin")).mode & 0o111).not.toBe(0);
    expect(readFileSync(path.join(ROOT, `${DOCKERFILE}.dockerignore`), "utf8").split("\n")).toContain("!images/shell/afk-kube-signin");
  });

  it("appends its readline settings to /etc/inputrc, from a file the build context lets in (AFK-6417)", () => {
    const dockerfile = readFileSync(path.join(ROOT, DOCKERFILE), "utf8");
    const into = copied(dockerfile).get("images/shell/inputrc");
    expect(into).toBeDefined();
    expect(dockerfile).toContain(`RUN cat ${into} >> /etc/inputrc`);
    expect(readFileSync(path.join(ROOT, `${DOCKERFILE}.dockerignore`), "utf8").split("\n")).toContain("!images/shell/inputrc");
  });

  it("reads a COPY of several files into a directory, and ignores a stage's", () => {
    const copies = copied("COPY --from=pty /a /a\nCOPY a/x.ts b/y.ts /opt/z/\nCOPY c.mts /opt/c.mts\n");
    expect([...copies]).toEqual([["a/x.ts", "/opt/z/x.ts"], ["b/y.ts", "/opt/z/y.ts"], ["c.mts", "/opt/c.mts"]]);
  });
});
