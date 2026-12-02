/**
 * Each repo's own instructions for agents (AFK-9118, AFK-9193): the
 * `AGENTS.md` at a repo's root, else its `CLAUDE.md`, read from the repo's
 * checkout on the hub as a session starts, for a Kiro engine to send as
 * steering (`kiroSteering` in `kiro-engine.ts`) and for a Claude Code session's
 * system prompt to carry after its briefing ({@link withRepoInstructions}).
 *
 * Neither engine finds them itself. kiro-cli 3.2.1 sends the model an
 * `AGENTS.md` only at the root of its cwd; one in a repo under the cwd joins
 * only once a tool reads or writes in that repo, it never reads a
 * `CLAUDE.md`, and a repo outside the cwd never joins at all. Claude Code
 * loads a `CLAUDE.md` only under its cwd, and for a directory outside it
 * (`--add-dir` with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`) only a
 * `CLAUDE.md` it can see as the CLI starts. A session's cwd is the product's
 * workspace, which holds no repo in a pod, and a Do works in a clone it makes
 * in its `$AFK_SCRATCH` after its CLI has started, so without this no repo's
 * instructions reached a Do on either engine.
 *
 * - **Which file.** `AGENTS.md` where the repo has one, else `CLAUDE.md`,
 *   else nothing. A `CLAUDE.md`'s imports (`@path` on a line, outside a code
 *   block) are put in place one level deep, as Claude Code does, where the
 *   path names a file inside the repo, so one that only imports `AGENTS.md`
 *   carries that file's text. An import that names nothing in the repo stays
 *   as written.
 * - **The cap.** At most {@link INSTRUCTIONS_CAP} characters a repo, kiro-cli's
 *   own cap on an `AGENTS.md`, since steering is sent again on every turn.
 *   A longer file is cut there, and marked cut, so the session is told to
 *   read the rest from the file. No file is read past what the cap can use.
 * - **Main as landed, inside the repo alone.** The hub reads these files with
 *   its own reach, and the text becomes instructions to every session on the
 *   product, so each file, the root's own and every import, is read from the
 *   commit the checkout's HEAD is at, main as the lander moved it, and never
 *   from the working tree: a file nobody landed, an ignored or untracked one
 *   among them, gives nothing. A link in the tree is followed only to another
 *   file of the same tree; one out of the repo, a directory or a submodule
 *   gives nothing. The commit goes with the text, so the session is told it.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { INSTRUCTIONS_CAP, type RepoInstructions } from "./runner-protocol";
import { repoInstructionsNote } from "./kiro-tools";

/** The files a repo's instructions come from, in the order tried. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** Each repo's instructions, in the order given, for the repos whose checkout is on disk; a repo with neither file has none. */
export async function repoInstructions(repos: readonly { name: string; localPath: string; cloned: boolean }[]): Promise<RepoInstructions[]> {
  const out: RepoInstructions[] = [];
  for (const repo of repos) {
    if (!repo.cloned) continue;
    const found = await instructionsOf(repo.localPath);
    if (!found) continue;
    const cut = found.content.length > INSTRUCTIONS_CAP;
    out.push({ repo: repo.name, file: found.file, commit: found.commit, content: cut ? found.content.slice(0, INSTRUCTIONS_CAP) : found.content, cut });
  }
  return out;
}

async function instructionsOf(root: string): Promise<{ file: string; commit: string; content: string } | null> {
  const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 100))?.toString("utf8").trim();
  if (!head || !/^[0-9a-f]{40,64}$/.test(head)) return null;
  for (const file of INSTRUCTION_FILES) {
    const text = await textAt(root, head, file);
    if (text === null) continue;
    return { file, commit: head, content: file === "CLAUDE.md" ? await withImports(text, root, head) : text };
  }
  return null;
}

/** At most this many bytes of a file are read: enough for one character past the cap however wide each is. */
const READ_CAP = 4 * (INSTRUCTIONS_CAP + 1);

/** How many links in a row a path may pass through before it gives nothing. */
const LINK_HOPS = 8;

/** How long one git call may take before it gives nothing. */
const GIT_MS = 10_000;

/** A path inside the repo, relative and normalised, or null where it leaves the repo or names its root. */
function inside(ref: string): string | null {
  if (ref.startsWith("~") || ref.endsWith("/") || path.posix.isAbsolute(ref)) return null;
  const rel = path.posix.normalize(ref);
  if (rel === "." || rel === ".." || rel.startsWith("../")) return null;
  return rel;
}

/** The text of a file the repo names, where the commit's tree holds it as a file, links in the tree followed; null otherwise. */
async function textAt(root: string, commit: string, ref: string): Promise<string | null> {
  let rel = inside(ref);
  for (let hop = 0; rel !== null && hop <= LINK_HOPS; hop++) {
    const entry = (await git(root, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", rel], 4096))?.toString("utf8");
    const m = entry ? /^(\d{6}) blob ([0-9a-f]{40,64})\t([^\0]*)\0/.exec(entry) : null;
    // Only the entry for the path itself: a directory's pathspec lists what is in it.
    if (!m || m[3] !== rel) return null;
    if (m[1] === "100644" || m[1] === "100755") return (await git(root, ["cat-file", "blob", m[2]], READ_CAP))?.toString("utf8") ?? null;
    if (m[1] !== "120000") return null;
    const target = (await git(root, ["cat-file", "blob", m[2]], 4096))?.toString("utf8");
    rel = target && !path.posix.isAbsolute(target) ? inside(path.posix.join(path.posix.dirname(rel), target)) : null;
  }
  return null;
}

/** A git call's output in the checkout at `root`, at most `cap` bytes of it; null where it fails. */
function git(root: string, args: string[], cap: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", root, ...args], { cwd: tmpdir(), stdio: ["ignore", "pipe", "ignore"], timeout: GIT_MS });
    const chunks: Buffer[] = [];
    let size = 0;
    let full = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (full) return;
      chunks.push(chunk);
      size += chunk.length;
      // Enough read: what follows is past the cap, so the call stops there.
      if (size >= cap) {
        full = true;
        child.kill();
      }
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(full || code === 0 ? Buffer.concat(chunks).subarray(0, cap) : null));
  });
}

const IMPORT = /(^|\s)@([^\s`]+)/g;

/** A `CLAUDE.md` with each import that names a file inside the repo's tree at `commit` put in place, one level deep. */
async function withImports(text: string, root: string, commit: string): Promise<string> {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !line.includes("@")) {
      out.push(line);
      continue;
    }
    let done = "";
    let at = 0;
    for (const m of line.matchAll(IMPORT)) {
      const imported = await textAt(root, commit, m[2]);
      if (imported === null) continue;
      done += line.slice(at, m.index) + m[1] + imported.replace(/\n$/, "");
      at = m.index + m[0].length;
    }
    out.push(done + line.slice(at));
  }
  return out.join("\n");
}

/**
 * A Claude Code session's system prompt with each repo's own instructions
 * after its briefing (AFK-9193), under the note a Kiro session's steering
 * gives each ({@link repoInstructionsNote}): the CLI never reads them from a
 * clone outside its cwd. The same as given where there are none.
 */
export function withRepoInstructions(briefing: string, instructions: readonly RepoInstructions[]): string {
  if (instructions.length === 0) return briefing;
  const notes = instructions.map((r) => repoInstructionsNote(r.repo, r.file, r.commit, r.content, r.cut, INSTRUCTIONS_CAP));
  return `${briefing.trimEnd()}\n\n# Each repo's own instructions\n\n${notes.join("\n")}`;
}

/** What a session's record keeps of the instructions it was given (AFK-9193): each file, its commit and size, and whether it was cut, never the text. */
export function carriedInstructions(instructions: readonly RepoInstructions[]): { repo: string; file: string; commit: string; chars: number; cut: boolean }[] {
  return instructions.map((r) => ({ repo: r.repo, file: r.file, commit: r.commit, chars: r.content.length, cut: r.cut }));
}
