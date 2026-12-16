import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Delivery } from "./domain/declared-tools";
import { movedRefusal, type MovedMark } from "./moved-mark";
import { writePushHook } from "./push-hook";
import { removeTree } from "./remove-tree";
import { repoDirName } from "./repo-path";

/**
 * afk's git remote, carried from the M5 to the hub at the switch (AFK-3357).
 *
 * Resting sessions revive in a cell by cloning their `s/<ref>/` branch from
 * the hub's remote, and those branches are only in the M5's bare repos under
 * `GIT_ROOT` (`git-remote.ts`). The M5's last push goes through its own
 * server, so its stop (AFK-3354) is what ends pushes: both halves refuse
 * until the store holds the moved mark. `exportRepos` bundles every product
 * repo the M5's store lists and `importRepos` mirrors each into the hub's
 * `GIT_ROOT`, joined by a pipe (`scripts/carry-git.mts`), as the transcript
 * carry is (`cells/transcript-carry.ts`).
 *
 * The stream is frames: a JSON header line, `{slug, repo, head, refs, bytes,
 * sha256}`, then exactly that many bytes of `git bundle --all`, and at the
 * end `{end: n, missing, empty}`. Each repo is whole or not at all: the
 * bundle is kept only where its hash and ref count hold, and goes into the
 * hub's bare repo as one atomic `fetch --prune '+refs/*:refs/*'`, so the
 * hub's copy is the M5's exactly, refs only the hub had (the fixture board's)
 * removed. A second run fetches the same refs and changes nothing.
 *
 * Main matters too: no checkout is carried, so the lander's sweep makes each
 * missing one by cloning main from the carried bare repo (AFK-3943), never
 * from the git of record, which lacks what a repo holding its push landed.
 * From then `prepareBare` mirrors main from that checkout.
 *
 * Nothing in Zot is carried (AFK-3357's grilling). Mac build outputs live on
 * the Mac that built them, which stays a Mac. A delivery pinned to the M5's
 * Zot would be read on a hub from its client's cell's Zot, which lacks it and
 * fails closed, so the export names those deliveries for re-evaluation
 * instead (`pinnedToOldZot`).
 */

const exec = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 30 * 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout.trim();
}

/** Why a carry's half must not run on this store, or null where it may. */
export function carryRefusal(side: "export" | "import", mark: MovedMark | null, env: Record<string, string | undefined> = process.env): string | null {
  if (!mark) {
    return side === "export"
      ? "this store holds no moved mark, so the M5 may still take pushes: run scripts/switch-off-m5.mts first (AFK-3354)"
      : "this store holds no moved mark, so it is not the board restored from the M5";
  }
  if (side === "import" && movedRefusal(mark, env)) return `this store's mark names ${mark.hub}, and this server is not that hub`;
  return null;
}

export interface RepoToCarry {
  slug: string;
  repo: string;
  /** Its bare repo on this machine. */
  bare: string;
}

export interface GitCarryHeader {
  slug: string;
  repo: string;
  /** The branch the bare repo's HEAD names, or null. */
  head: string | null;
  refs: number;
  bytes: number;
  sha256: string;
}

const named = (r: { slug: string; repo: string }) => `${r.slug}/${r.repo}`;

export interface GitExported {
  sent: number;
  refs: number;
  bytes: number;
  /** Repos with no bare copy here yet: nothing ever cloned or pushed them. */
  missing: string[];
  /** Repos whose bare copy holds no ref. */
  empty: string[];
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(/*turbopackIgnore: true*/ file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Every ref a bare repo holds, as `<sha> <ref>` lines, sorted: the sameness a second run reads. */
async function refList(bare: string): Promise<string[]> {
  const out = await git(["for-each-ref", "--format=%(objectname) %(refname)"], bare);
  return out ? out.split("\n").sort() : [];
}

const underS = (refs: string[]) => refs.filter((l) => l.split(" ")[1]?.startsWith("refs/heads/s/")).length;

/** Each repo as a frame of its `git bundle --all`, through a file so a repo of hundreds of megabytes is never held whole. */
export async function exportRepos(repos: RepoToCarry[], write: (chunk: Buffer) => Promise<void>): Promise<GitExported> {
  const out: GitExported = { sent: 0, refs: 0, bytes: 0, missing: [], empty: [] };
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-git-carry-"));
  try {
    for (const r of repos) {
      if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ r.bare, "HEAD"))) {
        out.missing.push(named(r));
        continue;
      }
      const refs = await refList(r.bare);
      if (!refs.length) {
        out.empty.push(named(r));
        continue;
      }
      const head = await git(["symbolic-ref", "--quiet", "HEAD"], r.bare).catch(() => null);
      const file = path.join(/*turbopackIgnore: true*/ dir, `${r.slug}--${r.repo}.bundle`);
      await git(["bundle", "create", "--quiet", file, "--all"], r.bare);
      const { size } = statSync(/*turbopackIgnore: true*/ file);
      const header: GitCarryHeader = { slug: r.slug, repo: r.repo, head: head || null, refs: refs.length, bytes: size, sha256: await sha256File(file) };
      await write(Buffer.from(`${JSON.stringify(header)}\n`));
      for await (const chunk of createReadStream(/*turbopackIgnore: true*/ file)) await write(chunk as Buffer);
      await removeTree(file);
      out.sent++;
      out.refs += refs.length;
      out.bytes += size;
    }
    await write(Buffer.from(`${JSON.stringify({ end: out.sent, missing: out.missing, empty: out.empty })}\n`));
  } finally {
    await removeTree(dir);
  }
  return out;
}

/** Reads a stream a line, or an exact count of bytes into a file, at a time. */
class Reader {
  private held: Buffer = Buffer.alloc(0);
  private done = false;
  constructor(private readonly it: AsyncIterator<Buffer | string>) {}

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.it.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const b = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
    this.held = this.held.length ? Buffer.concat([this.held, b]) : b;
    return true;
  }

  async line(max: number): Promise<string | null> {
    for (;;) {
      const nl = this.held.indexOf(10);
      if (nl >= 0) {
        const l = this.held.subarray(0, nl).toString("utf8");
        this.held = this.held.subarray(nl + 1);
        return l;
      }
      if (this.held.length > max) return null;
      if (!(await this.fill())) return null;
    }
  }

  /** Exactly `n` bytes into `file`, hashed on the way; null where the stream ends first. */
  async toFile(n: number, file: string): Promise<string | null> {
    const h = createHash("sha256");
    const ws = createWriteStream(file);
    const put = (b: Buffer) => new Promise<void>((resolve, reject) => ws.write(b, (e) => (e ? reject(e) : resolve())));
    let left = n;
    try {
      while (left > 0) {
        if (!this.held.length && !(await this.fill())) return null;
        const take = this.held.subarray(0, left);
        this.held = this.held.subarray(take.length);
        h.update(take);
        await put(take);
        left -= take.length;
      }
      return h.digest("hex");
    } finally {
      await new Promise<void>((resolve) => ws.end(resolve));
    }
  }
}

export interface GitCarried {
  repo: string;
  refs: number;
  /** How many of them are sessions' branches, under `s/`. */
  branches: number;
  /** False where the hub's copy already matched: a second run. */
  changed: boolean;
}

export interface GitImported {
  carried: GitCarried[];
  /** Each repo refused, with why: never anything of its content. */
  refused: { repo: string; why: string }[];
  /** What the export named and couldn't send, as its end frame says. */
  unsent: { repo: string; why: string }[];
  /** False where the stream ended before its end frame, or broke a frame. */
  complete: boolean;
}

/** A frame's names, kept only where they are a repo's as `git-remote.ts` addresses them. */
const fitName = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 100 && repoDirName(s) === s;
const shown = (s: unknown) => String(s).replace(/[^a-z0-9._-]/gi, "?").slice(0, 64);

/**
 * Mirror each framed bundle into the bare repo `bareOf` names for it, or
 * refuse it where the store has no such repo (null). The bare repo is made
 * where the hub has none and given afk's push hook (`writePushHook`, by
 * rename), which `prepareBare` puts back at any request where it differs;
 * the hooks are never fetched. Each bundle
 * waits in `scratch` while it is checked: on a hub, beside `GIT_ROOT` on its
 * volume, since a pod's own disk may not hold the biggest repo.
 */
export async function importRepos(
  input: AsyncIterable<Buffer | string>,
  bareOf: (slug: string, repo: string) => Promise<string | null>,
  scratch = tmpdir(),
): Promise<GitImported> {
  const out: GitImported = { carried: [], refused: [], unsent: [], complete: false };
  const r = new Reader(input[Symbol.asyncIterator]());
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ scratch, "afk-git-carry-"));
  try {
    for (;;) {
      const line = await r.line(4096);
      if (line === null) return out;
      let h: Partial<GitCarryHeader> & { end?: unknown; missing?: unknown; empty?: unknown };
      try {
        h = JSON.parse(line);
      } catch {
        return out;
      }
      if (typeof h.end === "number") {
        out.complete = h.end === out.carried.length + out.refused.length;
        const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(x)) : []);
        for (const repo of names(h.missing)) out.unsent.push({ repo, why: "the M5 has no bare copy of it, so the hub makes its own" });
        for (const repo of names(h.empty)) out.unsent.push({ repo, why: "its bare copy on the M5 holds no ref" });
        return out;
      }
      const { slug, repo, head, refs, bytes, sha256 } = h;
      if (typeof slug !== "string" || typeof repo !== "string" || typeof sha256 !== "string" || !Number.isInteger(bytes) || bytes! < 0 || !Number.isInteger(refs)) return out;
      const file = path.join(/*turbopackIgnore: true*/ dir, "repo.bundle");
      const hash = await r.toFile(bytes!, file);
      if (hash === null) return out;
      const name = `${shown(slug)}/${shown(repo)}`;
      const refuse = (why: string) => out.refused.push({ repo: name, why });
      if (hash !== sha256) {
        refuse("its bytes do not match its hash");
        continue;
      }
      if (!fitName(slug) || !fitName(repo) || (head !== null && (typeof head !== "string" || !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(head)))) {
        refuse("not a repo of afk's remote");
        continue;
      }
      const bare = await bareOf(slug, repo);
      if (!bare) {
        refuse("the store has no such repo");
        continue;
      }
      try {
        const heads = (await git(["bundle", "list-heads", file], dir)).split("\n").filter((l) => / refs\//.test(l));
        if (heads.length !== refs) {
          refuse(`its bundle holds ${heads.length} refs, not the ${refs} its header names`);
          continue;
        }
        if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ bare, "HEAD"))) {
          mkdirSync(bare, { recursive: true });
          await git(["init", "--quiet", "--bare", bare], dir);
        }
        mkdirSync(path.join(/*turbopackIgnore: true*/ bare, "hooks"), { recursive: true });
        await writePushHook(bare);
        const before = await refList(bare);
        // One ref transaction: every ref moves, or none does.
        await git(["fetch", "--quiet", "--atomic", "--prune", "--no-write-fetch-head", file, "+refs/*:refs/*"], bare);
        if (head) await git(["symbolic-ref", "HEAD", head], bare);
        const after = await refList(bare);
        out.carried.push({ repo: name, refs: after.length, branches: underS(after), changed: before.join("\n") !== after.join("\n") });
      } catch (e) {
        refuse(`git refused it: ${((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n").pop()}`);
      } finally {
        await removeTree(file);
      }
    }
  } finally {
    await removeTree(dir);
  }
}

/**
 * The deliveries a hub can't carry on from as they stand (AFK-3357): each
 * evaluated or running one with an image pinned to the M5's Zot, which on a
 * hub is read from its client's cell's Zot and isn't there. Re-evaluated on
 * the hub, the cell builds it again.
 */
export function pinnedToOldZot(deliveries: Pick<Delivery, "id" | "target" | "state" | "pins">[], zotHost: string): { id: string; target: string; state: string; images: number }[] {
  const prefix = `${zotHost}/`;
  return deliveries
    .filter((d) => d.state === "evaluated" || d.state === "running")
    .map((d) => ({ id: d.id, target: d.target, state: d.state, images: Object.entries(d.pins ?? {}).filter(([k, v]) => k.startsWith("image.") && typeof v === "string" && v.startsWith(prefix)).length }))
    .filter((d) => d.images > 0);
}
