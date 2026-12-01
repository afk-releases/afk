"use client";

import { useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { type NotLandedCommits, type Product, type ProductRepo } from "@/lib/domain/products";
import { type RepoLandingSummary } from "@/lib/domain/releases";
import { useDetail } from "@/lib/client-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import RepoGateChip from "./RepoGateChip";
import Loading from "./Loading";
import Markdown, { clickEditsBody } from "./Markdown";
import ReleasesCard from "./ReleasesCard";
import { Card } from "./OverviewCard";
import type { Scope } from "@/lib/scope";
import { OVERVIEW_COLUMN, OverviewBands, SectionHead, useOverview } from "./OverviewDashboard";
import { checkColumn, failedOrLost } from "@/lib/check-column";
import { ScrollRegion } from "./ScrollRegion";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * Overview: how this product is doing, then what it is. The dashboard leads
 * (AFK-981): Now, This week and Worth a look, cut to the product. Below it,
 * Goals folded to their first paragraph, Releases and Repos; Plan is the
 * one list of epics (AFK-6134). The standing roles and the two passes are
 * on each manager's own page (AFK-832), and how the product is run — its ref prefix, spend
 * ceiling, credentials and Archive — is its Settings (AFK-980).
 * The workspace's path is the header's ⋯ menu's Copy workspace path, and a
 * missing checkout is a Worth a look row; the Measures card retired into
 * This week.
 *
 * The Repos card is the one place a repo is described — its remote, how work
 * lands in it and its last landing with its checks (AFK-637). The Releases
 * card above says how far each thing released has got. The runs
 * each repo declared on a Mac's afk went with AFK-2282.
 */
export default function ProductOverview({
  scope,
  product,
  unpushed,
  notLanded,
  onChanged,
}: {
  scope: Extract<Scope, { kind: "product" }>;
  product: Product;
  unpushed: Record<string, number | null>;
  /** Each repo landing through pull requests, its commits afk didn't land (AFK-10413). */
  notLanded?: Record<string, NotLandedCommits>;
  onChanged: () => void;
}) {
  const { data: envData, failure: envFailure } = useDetail<{ landings: Record<string, RepoLandingSummary> }>(
    `/api/products/${encodeURIComponent(product.id)}/environments`,
  );
  const { data: read, failure } = useOverview(scope);
  return (
    <div className={OVERVIEW_COLUMN}>
      {read ? <OverviewBands scope={scope} read={read} /> : <Loading failure={failure} />}

      <section aria-labelledby="h-goals">
        <SectionHead id="h-goals" title="Goals" />
        <AskCard product={product} onChanged={onChanged} folded />
      </section>

      <ReleasesCard scope={scope} productId={product.id} />

      <ReposCard
        product={product}
        landings={envData?.landings ?? null}
        landingsFailure={envFailure}
        unpushed={unpushed}
        notLanded={notLanded}
        onChanged={onChanged}
      />
    </div>
  );
}

/**
 * Goals: what this product must become and the constraints on it, markdown
 * at any length (AFK-373), edited in place exactly as a todo body is — click
 * to edit, click away saves. Still the ask; it needed no second entity to be
 * one, only a bigger name.
 */
export function AskCard({
  product,
  onChanged,
  emptyText = "No goals yet — what this product must become and the constraints on it. Click to add.",
  folded = false,
}: {
  product: Product;
  onChanged: () => void;
  /** What an empty field says; the product manager's tab calls it the first thing to fix. */
  emptyText?: string;
  /**
   * Overview's way (AFK-981): under a heading of the page's own, folded to
   * its first paragraph with Show all.
   */
  folded?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(product.ask);
  // The goals are an Admin's of the product to write (AFK-1267).
  const send = useWrite("PATCH", `/api/products/${encodeURIComponent(product.id)}`, product.id);
  const writes = send !== null;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // The goals as typed stay on the card, reading Saving…, until afk answers (AFK-4644).
  const [saving, setSaving] = useState(false);
  // A refusal reads on the card, where Saving… stood (AFK-11246).
  const { failure, saying } = usePressFailure();
  async function save() {
    setEditing(false);
    if (draft === product.ask || !send) return;
    setSaving(true);
    try {
      await saying("Could not save the goals", send({ body: { ask: draft } }));
      await onChanged();
    } finally {
      setSaving(false);
    }
  }

  // A function, not a component: a component made here would be a new type
  // each render, and remount the textarea under the cursor.
  const frame = (children: React.ReactNode) =>
    folded ? (
      <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3">{children}</div>
    ) : (
      <Card label="Goals">{children}</Card>
    );

  if (editing && writes) {
    return (
      frame(
        <Textarea
          ref={ref}
          autoFocus
          rows={Math.max(4, draft.split("\n").length + 1)}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          className="w-full resize-y font-mono text-sm"
        />,
      )
    );
  }

  const ask = saving ? draft : product.ask;
  const paragraphs = ask.trim().split(/\n\s*\n/);
  const shown = folded && !open ? paragraphs[0] : ask;
  const more = folded && paragraphs.length > 1;

  return frame(
    <>
      <div
        className={writes && !saving ? "cursor-text text-sm" : "text-sm"}
        onClick={(e) => {
          if (!writes || saving || !clickEditsBody(e)) return;
          setDraft(product.ask);
          setEditing(true);
        }}
      >
        {ask ? (
          <Markdown>{shown}</Markdown>
        ) : (
          <span className="text-muted-foreground">{writes ? emptyText : "No goals yet."}</span>
        )}
      </div>
      {saving && (
        <p role="status" className="text-xs text-muted-foreground">
          Saving…
        </p>
      )}
      <PressRefusal line={failure} />
      {product.ask && (
        <p className="text-xs text-muted-foreground">
          {writes
            ? "Click to edit — what this must become and the constraints on it. A product session grills it."
            : "What this must become and the constraints on it. An Admin of this product writes it."}
          {more && (
            <>
              {" · "}
              <button type="button" className="-my-3 inline-flex min-h-11 min-w-11 items-center justify-center text-primary hover:underline lg:my-0 lg:inline lg:min-h-0 lg:min-w-0" onClick={() => setOpen(!open)}>
                {open ? "Show less" : "Show all"}
              </button>
            </>
          )}
        </p>
      )}
    </>,
  );
}

/** Which codebases this product is made of, and how work lands in each. */
function ReposCard({
  product,
  landings,
  landingsFailure,
  unpushed,
  notLanded,
  onChanged,
}: {
  product: Product;
  /** Each repo's last landing, null until the environments read answers (AFK-8506). */
  landings: Record<string, RepoLandingSummary> | null;
  /** Why that read failed, while it has no answer. */
  landingsFailure: string | null;
  unpushed: Record<string, number | null>;
  notLanded?: Record<string, NotLandedCommits>;
  onChanged: () => void;
}) {
  return (
    <Card
      id="repos"
      label={`Repos${product.repos.length > 0 ? ` · ${product.repos.length}` : ""}`}
    >
      {product.repos.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No repos yet. Ask a session to add one: a git URL clones something
          that already stands, a blank one starts empty.
        </p>
      ) : (
        product.repos.map((repo, i) => (
          <RepoBlock
            key={repo.name}
            productId={product.id}
            repo={repo}
            landing={landings?.[repo.name] ?? null}
            landingRead={landings === null ? { failure: landingsFailure } : undefined}
            unpushed={repo.name in unpushed ? unpushed[repo.name] : undefined}
            notLanded={notLanded?.[repo.name]}
            first={i === 0}
            onChanged={onChanged}
          />
        ))
      )}
      {product.archivedRepos.length > 0 && (
        <ArchivedRepos repos={product.archivedRepos} />
      )}
    </Card>
  );
}

/**
 * The repos retired from this product (AFK-147): one muted line at the foot
 * of the Repos card, closed and naming them, which opens into a row each. Out
 * of the list above and out of its count, because the card says what the
 * product is made of today — and closed by default. A session restores one
 * with `archive_repo` (TODO-73).
 */
function ArchivedRepos({ repos }: { repos: ProductRepo[] }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mt-2.5 flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          className="-ml-1.5 shrink-0 pl-1.5 text-muted-foreground"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
          Archived · {repos.length}
        </Button>
        {!open && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {repos.map((repo) => repo.name).join(", ")}
          </span>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-2 pl-4.5">
          {repos.map((repo) => (
            <div key={repo.name} className="flex min-w-0 items-center gap-2.5">
              <span className="text-sm font-medium whitespace-nowrap text-muted-foreground">
                {repo.name}
              </span>
              {/* The remote is the one thing on the row that can go: below
                  `sm` the name is the whole of what it is for. */}
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground max-sm:hidden">
                {repo.remoteUrl ?? "local-only"}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One repo, completely: what it is and how work lands in it. The repo line
 * carries no dot and no status word: a repo has no running state of its own.
 */
export function RepoBlock({
  productId,
  repo,
  landing,
  landingRead,
  unpushed,
  notLanded,
  first,
  onChanged,
}: {
  productId: string;
  repo: ProductRepo;
  /** Its last landing and that landing's checks (AFK-637). */
  landing: RepoLandingSummary | null;
  /**
   * Present while the read that brings `landing` hasn't answered, with its
   * failure once it failed: the landing line reads Loading… or the shared
   * line in its place, never nothing, which would say all is well (AFK-8506).
   */
  landingRead?: { failure: string | null };
  /** Commits waiting to be pushed; null = no upstream to measure against, undefined = this repo pushes itself. */
  unpushed: number | null | undefined;
  /** The commits afk didn't land, for a repo landing through pull requests (AFK-10413). */
  notLanded?: NotLandedCommits;
  first: boolean;
  onChanged: () => unknown;
}) {
  const [pushing, setPushing] = useState(false);
  // A refusal reads under the repo's line, beside Push (AFK-11246).
  const { failure, saying } = usePressFailure();
  const [showChecks, setShowChecks] = useState(false);
  // Pushing is an Admin's of the product, as the route's need says.
  const send = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/repos/push`, productId);

  async function push() {
    if (!send) return;
    setPushing(true);
    await saying(`Could not push ${repo.name}`, send({ body: { repo: repo.name } }));
    // Pushing… holds until the read after it lands (AFK-11246).
    await onChanged();
    setPushing(false);
  }

  return (
    <div
      className={`flex flex-col gap-1 ${first ? "" : "mt-2.5 border-t border-border pt-2.5"}`}
    >
      {/* The name and its actions share a line and wrap together, so a long
          repo name pushes the buttons to their own row rather than off it. */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="text-sm font-medium">{repo.name}</span>
        {!repo.cloned && (
          <Badge className="bg-warning-soft text-warning">no checkout</Badge>
        )}
        <RepoGateChip productId={productId} repo={repo} notLanded={notLanded} onChanged={onChanged} />
        {/* Only a held repo carries this, and only when it is holding
            something: the chip already says a quiet hold is a hold, so a
            badge on top of it would be a second way to say nothing. */}
        {unpushed === null && (
          <Badge className="bg-warning-soft text-warning">no upstream</Badge>
        )}
        {typeof unpushed === "number" && unpushed > 0 && (
          <Badge className="bg-warning-soft text-warning">
            {unpushed} unpushed
          </Badge>
        )}
        <span className="ml-auto flex items-center gap-0.5">
          {landingRead && <Loading inline className="px-1.5 text-xs" failure={landingRead.failure} name="The last landing" />}
          {landing && <LandingLine landing={landing} open={showChecks} onToggle={() => setShowChecks((o) => !o)} />}
          {send && typeof unpushed === "number" && unpushed > 0 && (
            <Button
              variant="ghost"
              size="xs"
              className="text-primary"
              disabled={pushing}
              onClick={push}
            >
              {pushing ? "Pushing…" : "Push"}
            </Button>
          )}
        </span>
      </div>
      <PressRefusal line={failure} />
      {/* Flush under the name, not indented: there is nothing to align past. */}
      <p className="font-mono text-xs text-muted-foreground break-all">
        {repo.remoteUrl ?? "local-only"}
      </p>
      {showChecks && landing && <FailedChecks landing={landing} />}
    </div>
  );
}

/**
 * A repo's last landing and its checks (AFK-637): "landed 14 min ago ·
 * checks 7/7", or, where it failed, "landing failed · checks 5/7" in the
 * warning colour, which opens the failed checks' output. The session that
 * landed already had them from `land`; this is where everyone else sees them.
 */
function LandingLine({ landing, open, onToggle }: { landing: RepoLandingSummary; open: boolean; onToggle: () => void }) {
  const passed = landing.checks.filter((c) => checkColumn(c.state) === "passed").length;
  // A skipped check (AFK-2435) never ran: it is counted apart, never as passed or failed.
  const skipped = landing.checks.filter((c) => c.state === "skipped").length;
  // A stopped one (AFK-2483) was ended by another's failure: counted apart too.
  const stopped = landing.checks.filter((c) => c.state === "stopped").length;
  const ran = landing.checks.filter((c) => checkColumn(c.state) !== "not_run").length;
  const checks = landing.checks.length > 0 ? ` · checks ${passed}/${ran}${skipped > 0 ? `, ${skipped} skipped` : ""}${stopped > 0 ? `, ${stopped} stopped` : ""}` : "";
  const when = formatDistanceToNowStrict(new Date(landing.at), { addSuffix: true });
  if (landing.state === "landed" || landing.state === "opened") {
    return (
      <span className="px-1.5 text-xs text-muted-foreground">
        landed {when}
        {checks}
      </span>
    );
  }
  if (landing.state === "held") {
    return (
      <span className="px-1.5 text-xs text-muted-foreground" title={when}>
        waiting for the Security lead's verdict{checks}
      </span>
    );
  }
  const word =
    landing.state === "conflict"
      ? "landing conflicted"
      : landing.state === "interrupted"
        ? "landing interrupted"
        : landing.state === "declined"
          ? "guardrail change declined"
          : "landing failed";
  return (
    <Button variant={open ? "secondary" : "ghost"} size="xs" className="text-warning" onClick={onToggle} title={when}>
      {word}
      {checks}
    </Button>
  );
}

/** The output of the checks that didn't pass, under the repo's name line. */
function FailedChecks({ landing }: { landing: RepoLandingSummary }) {
  const failed = landing.checks.filter((c) => failedOrLost(c.state));
  return (
    <div className="mt-1 flex flex-col gap-1.5 pl-4.5">
      {failed.length === 0 ? (
        <p className="text-xs text-muted-foreground">No check failed: the landing stopped at another step, which the session that landed was told.</p>
      ) : (
        failed.map((c) => (
          <div key={c.name} className="flex flex-col gap-1">
            <p className="text-xs">
              <span className="font-medium">{c.name}</span> <span className="text-warning">{c.state.replace("_", " ")}</span>
            </p>
            {c.output && (
              <ScrollRegion
                as="pre"
                label={`${c.name} output`}
                className="max-h-56 overflow-auto rounded-lg border border-border bg-secondary px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap"
              >
                {c.output.split("\n").slice(-40).join("\n")}
              </ScrollRegion>
            )}
          </div>
        ))
      )}
    </div>
  );
}
