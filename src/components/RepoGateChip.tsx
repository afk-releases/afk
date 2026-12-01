"use client";

import { useId, useState } from "react";
import { ArrowRight, CirclePause, GitPullRequest } from "lucide-react";
import type { NotLandedCommits, ProductRepo } from "@/lib/domain/products";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { mergeWhen } from "@/lib/pull-requests/record";

/**
 * How work lands in one repo, and where you change it. A chip in the repo
 * row's badge cluster beside `no checkout`, because how work lands is a
 * property of the repo like that one is — not of a todo, which is on a
 * product and names no repo at all.
 *
 * A popover rather than a bare switch, following the todo-prefix chip: the app
 * already explains a consequential per-item setting that way. Not
 * destructive-coloured — toggling it is reversible and harms nothing, so it
 * takes the neutral chip vocabulary.
 *
 * Every repo lands direct to main (AFK-742): the pull-request gate it once
 * carried is gone. A repo with a push branch (AFK-10294) names that branch
 * in place of main, since that is what a landing writes on the record. A
 * repo that lands through pull requests (AFK-10411) reads *pull requests
 * into main*, and its popover says what that does in place of the switch,
 * which can't stand beside it, and lists the commits on main afk didn't
 * land, since afk's main follows main there (AFK-10413). What is left is holding the push, and the chip's own
 * label carries it, so a repo that is holding says so without being opened —
 * otherwise it would read identically to one that pushes, and the unpushed
 * badge would be the only clue, which a held repo with nothing outstanding
 * does not have.
 *
 * Holding takes the same neutral chip as pushing, one shade less muted, and
 * deliberately not peach: it is the same route with a step withheld, and a
 * chosen configuration is not a warning. Peach on the row belongs to the
 * unpushed count, which is the part actually waiting on somebody.
 */
export default function RepoGateChip({
  productId,
  repo,
  notLanded,
  onChanged,
}: {
  productId: string;
  repo: ProductRepo;
  /** The commits on main afk didn't land in the last 30 days, for a repo landing through pull requests; absent until read. */
  notLanded?: NotLandedCommits;
  onChanged: () => unknown;
}) {
  const [open, setOpen] = useState(false);
  // Set while the switch's write is out: it locks, keeping focus and the stored value, with Saving… beside it until afk answers (AFK-10591)
  // and the read after it lands, a refusal read under it in the popover (AFK-11246).
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  const switchId = useId();
  const held = !repo.autoPush;
  // Landing through pull requests (AFK-10411), which a held repo never does.
  const prs = !!repo.pullRequests && !held;
  // How a repo lands is an Admin's of the product to change (AFK-1267).
  const send = useWrite("PATCH", `/api/products/${encodeURIComponent(productId)}/repos`, productId);

  async function set(patch: { autoPush?: boolean }) {
    if (!send) return;
    setBusy(true);
    await saying(`Could not change how work lands in ${repo.name}`, send({ body: { name: repo.name, ...patch } }));
    await onChanged();
    setBusy(false);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button title="How work lands in this repo" className="-my-2.5 inline-flex min-h-11 max-w-full min-w-0 items-center lg:my-0 lg:min-h-0">
            <Badge
              className={
                held
                  ? "max-w-full gap-1 border border-border bg-transparent text-foreground"
                  : "max-w-full gap-1 border border-border bg-transparent text-muted-foreground"
              }
            >
              {held ? <CirclePause className="size-3 shrink-0" /> : prs ? <GitPullRequest className="size-3 shrink-0" /> : <ArrowRight className="size-3 shrink-0" />}
              {/* A push branch (AFK-10294) can be long, and only the name gives way at 320. */}
              {prs ? <>pull requests into main</> : <>direct to {repo.pushBranch ? <span className="min-w-0 truncate">{repo.pushBranch}</span> : <>main</>}</>}
              {held && " · held"}
            </Badge>
          </button>
        }
      />
      <PopoverContent align="start">
        {prs ? (
          <>
            <p className="text-xs text-muted-foreground">
              Each landing on this repo opens a pull request on GitHub, and afk merges it{" "}
              {mergeWhen(repo.pullRequests?.merge, repo.pullRequests?.method ?? "rebase")}, or adds it to main&apos;s merge
              queue where main needs one. afk never pushes main here.
            </p>
            {notLanded && <NotLanded commits={notLanded} />}
          </>
        ) : (
          <>
            {/* Named by a label pointing at it, so Saving… sits beside the switch, outside its name (AFK-10591). */}
            <div className="flex items-center gap-2.5 text-sm">
              <Switch
                id={switchId}
                checked={repo.autoPush}
                disabled={!send}
                readOnly={busy}
                onCheckedChange={(next) => set({ autoPush: next === true })}
              />
              <label htmlFor={switchId}>Push when it lands</label>
              {busy && (
                <span role="status" className="text-xs text-muted-foreground">
                  Saving…
                </span>
              )}
            </div>
            <PressRefusal line={failure} />
            <p className="text-xs text-muted-foreground">
              Turn it off to see the work before the world does: a session still
              commits, fast-forwards into main and restarts the run, then stops.
              The commits wait here with a Push button until you have looked at
              them.
              {!send && " An Admin of this product changes it."}
            </p>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * The commits on main afk didn't land (AFK-10413): how many in the last 30
 * days and the newest five, each its short sha, author and subject, in the
 * words of AFK-10372's plan. The author is the name alone, never the email.
 */
function NotLanded({ commits }: { commits: NotLandedCommits }) {
  if (commits.count === 0) {
    return (
      <div className="text-xs">
        <p className="font-medium">Commits on main afk didn&apos;t land</p>
        <p className="text-muted-foreground">None in the last 30 days</p>
      </div>
    );
  }
  return (
    <div className="text-xs">
      <p className="font-medium">
        Commits on main afk didn&apos;t land: {commits.count} in the last 30 days
      </p>
      <ul className="mt-1 flex flex-col gap-0.5">
        {commits.newest.map((c) => (
          <li key={c.sha} className="flex min-w-0 gap-1.5">
            <span className="shrink-0 font-mono text-muted-foreground">{c.sha.slice(0, 7)}</span>
            <span className="shrink-0">{c.author.replace(/\s*<[^>]*>\s*$/, "")}</span>
            <span className="min-w-0 truncate text-muted-foreground" title={c.subject}>{c.subject}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
