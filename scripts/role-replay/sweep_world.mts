// A past read_sweep's answers, built with afk's own sweepAnswer over a stretch's world: sweep_world.mts WORLD_JSON > answers.json
// WORLD_JSON is sweep_world.py's: SweepWorld less each landing's names, which are read here as read_sweep reads them, by
// diffing the main the landing was checked on against the commit it landed, in RR_AFK or RR_DEPLOY by its repo.
// The answers are {pages: [{from, text}], refs: {ref: text}}: the read from the stretch's start, each read on from where a
// cut answer stopped, and each landing's or `hub` delivery's ref read whole, as a call naming that ref reads it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const A = join(process.env.RR_AFK ?? join(import.meta.dirname, "..", ".."), "src/lib");
const { sweepAnswer } = await import(join(A, "sweep-read.ts"));
const { DIFF_PATHSPECS, diffNames, oneSided } = await import(join(A, "sweep-names.ts"));
const w = JSON.parse(readFileSync(process.argv[2], "utf8"));
const repos: Record<string, string | undefined> = { afk: process.env.RR_AFK, "afk-deploy": process.env.RR_DEPLOY };
for (const l of w.landings) {
  const git = repos[l.repoName];
  if (!l.base || !git) { l.names = { unread: l.base ? `no clone of ${l.repoName} here` : "its landing kept no main it was checked on" }; continue; }
  try {
    const out = execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "-U0", l.base, l.landedSha, "--", ...DIFF_PATHSPECS], { cwd: git, maxBuffer: 1 << 28 }).toString();
    l.names = oneSided(diffNames(out));
  } catch (e) {
    l.names = { unread: `git diff failed: ${String(e).slice(0, 200)}` };
  }
}
const after = (from: string) => (t: string) => Date.parse(t) > Date.parse(from);
const text = async (x: object) => {
  const answer = await sweepAnswer({ ...w, ...x });
  answer.mark = "none: this replay keeps no mark";
  return answer;
};
const pages: { from: string; text: string }[] = [];
let from: string = w.from;
for (let k = 0; k < 20; k++) {
  const later = after(from);
  const answer = await text({
    from,
    landings: w.landings.filter((l: { landedAt: string }) => later(l.landedAt)),
    hub: w.hub.filter((d: { deliveredAt: string }) => later(d.deliveredAt)),
    closed: w.closed.filter((c: { closedAt: string }) => later(c.closedAt)),
    lifts: w.lifts.filter((l: { at: string }) => later(l.at)),
  });
  pages.push({ from, text: JSON.stringify(answer) });
  if (!answer.cut || answer.to === from || Date.parse(answer.to) >= Date.parse(w.to)) break;
  from = answer.to;
}
const refs: Record<string, string> = {};
const named = new Set<string>([...w.landings.map((l: { ref: string }) => l.ref), ...w.hub.flatMap((d: { refs: string[] | null }) => d.refs ?? [])]);
for (const ref of named) refs[ref] = JSON.stringify(await text({ ref, landings: w.landings.filter((l: { ref: string }) => l.ref === ref) }));
process.stdout.write(JSON.stringify({ pages, refs }));
