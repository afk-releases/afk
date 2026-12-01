"use client";

import { Fragment, useEffect, useState, type RefObject } from "react";
import { ChevronRight, CircleCheck } from "lucide-react";
import type { GateState } from "@/lib/domain/delivery-chains";
import type { AskOutput, Todo } from "@/lib/domain/todos";
import type { ClickOp, ClickOpRun, ClickOpRunScript, SettingsWrite } from "@/lib/domain/click-ops";
import { approverWords, type DeclaredHost, type PaneReach } from "@/lib/domain/click-op-platforms";
import { runReach } from "@/lib/click-op-device";
import { useDetail } from "@/lib/client-data";
import { clickOpApproverWords, clickOpGateKey, clickOpSites } from "@/lib/click-op";
import { momentDayWords, momentNearWords, momentWords } from "@/lib/moment-words";
import { Button } from "@/components/ui/button";
import { ApprovalCount } from "./ApprovalLines";
import ReadingWords from "./ReadingWords";
import { allTicked, AskDoneButton, AskFindingBanner, AskSteps, type AskDrafts, type AskFinding } from "./AskPane";
import { useWrite } from "./useWrite";
import { useYou } from "./you-context";
import PressRefusal from "./PressRefusal";
import ClickOpRunView from "./ClickOpRun";
import ClickOpSettings from "./ClickOpSettings";
import { KIND_LABELS, KindHosts } from "./ClickOpHosts";

/**
 * A click op's pane (AFK-10219, the click ops design's desk-approve,
 * phone-approve, desk-myself and desk-todo-page boards), in the Inbox and
 * on the todo's own page. It leads with what will be true once it is done,
 * then the account it acts as, what it reaches, its undo and the hosts
 * afk's browser goes to, each by name (the Security lead's decision 23),
 * the steps folded, and Approve beside Do it myself.
 *
 * Approve is a vote on the click op's gate in the group the act needs
 * (`click-op-approve.ts`), so where the reader isn't in that group the
 * line *Waiting for a Production approver* stands in its place, once the
 * gate's first reading is in and says so. Approve
 * sends the hash of the click op as drawn, and the route refuses one that
 * changed since. Once approved, a line says who approved it and when, and
 * the list stays as *What you approved*, or *What was approved* to a
 * reader who didn't approve it. Approve starts afk's browser (AFK-10220),
 * and from then on the pane draws its latest run (`ClickOpRun.tsx`) above
 * that list. While Click ops are off on this AFK, Approve isn't offered,
 * and a line says so. Do it myself opens the ask's own steps, their paste
 * field and Done; *Let afk do it* returns to Approve.
 *
 * *Browser goes to* lists every host the driver reaches, by kind, as the
 * driver's plan reads them now, and who declared a platform a product or
 * its client declared (AFK-11816, rows P1 to P3): Approve sends the hash
 * that read carries, which binds the declaration as drawn. Where no plan
 * stands, Approve's place says why, and Do it myself stays.
 */

/** A click op's driver runs, as its pane reads them (`/api/todos/[id]/click-op`), and where its browser goes. */
interface RunsPayload {
  on: boolean;
  runs: ClickOpRun[];
  reach?: PaneReach | null;
}

interface GatePayload extends GateState {
  hub: boolean;
  you: { id: string; name: string; as: { asRole: string; asSource: string } | null; approved: boolean } | null;
}

/** What it states, as the pane's first list: the effect, then Acts as, Reaches, Undo and Browser goes to, or a run's Runs, Signs in at and Run reaches. */
export function ClickOpFacts({ clickOp, heading, reach = null }: { clickOp: ClickOp; heading: string; reach?: PaneReach | null }) {
  return (
    <section aria-label={heading} className="flex flex-col gap-2">
      <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">{heading}</h3>
      <p className="text-sm leading-relaxed">{clickOp.effect}</p>
      <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm max-sm:grid-cols-[6rem_minmax(0,1fr)]">
        <dt className="text-xs leading-5 text-muted-foreground">Acts as</dt>
        <dd>
          <span className="font-medium">{clickOp.account}</span> on {clickOp.platform}
        </dd>
        {clickOp.signIn.kind === "device_code" && clickOp.signIn.aws && (
          // An AWS run's account and permission set, and where its Identity Center is (AFK-10227), before Approve.
          <>
            <dt className="text-xs leading-5 text-muted-foreground">In account</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono text-xs">{clickOp.signIn.aws.accountId}</span> as <span className="font-medium">{clickOp.signIn.aws.role}</span>, through Identity Center in {clickOp.signIn.aws.region}
            </dd>
          </>
        )}
        <dt className="text-xs leading-5 text-muted-foreground">Reaches</dt>
        <dd>{clickOp.reach}</dd>
        <dt className="text-xs leading-5 text-muted-foreground">Undo</dt>
        <dd>{clickOp.undo}</dd>
        {clickOp.signIn.kind === "device_code" && clickOp.run ? (
          <RunFacts clickOp={clickOp} run={clickOp.run} />
        ) : (
          <BrowserFacts clickOp={clickOp} reach={reach} />
        )}
      </dl>
    </section>
  );
}

/** A why as it reads after a colon: its first letter small, its full stop gone. */
function afterColon(why: string): string {
  const s = why.replace(/\.$/, "");
  return /^No /.test(s) ? `no ${s.slice(3)}` : s;
}

/**
 * Where afk's browser goes (AFK-11816, rows P1 to P3): the platform's own
 * sites and the click op's own, then a row for each other kind of host, and
 * who declared a declared platform. Until the pane's read is in, the click
 * op's own words; where no plan stands, why.
 */
function BrowserFacts({ clickOp, reach }: { clickOp: ClickOp; reach: PaneReach | null }) {
  if (reach?.refused) {
    return (
      <>
        <dt className="text-xs leading-5 text-muted-foreground max-sm:col-span-2">Browser goes to</dt>
        <dd className="max-sm:col-span-2">Nowhere yet: {afterColon(reach.refused)}</dd>
      </>
    );
  }
  const hosts = reach?.hosts ?? clickOp.hosts.map((host): DeclaredHost => ({ host, kind: "own" }));
  const own = hosts.filter((h) => h.kind === "own");
  return (
    <>
      {/* On a phone the hosts take a row of their own under the label, as phone-approve draws them. */}
      <dt className="text-xs leading-5 text-muted-foreground max-sm:col-span-2">Browser goes to</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere] max-sm:col-span-2">
        {clickOpSites(clickOp)}: <KindHosts hosts={own} />
      </dd>
      {KIND_LABELS.map(([kind, label]) => {
        const these = hosts.filter((h) => h.kind === kind);
        if (!these.length) return null;
        return (
          <Fragment key={kind}>
            <dt className="text-xs leading-5 text-muted-foreground max-sm:col-span-2">{label}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere] max-sm:col-span-2">
              <KindHosts hosts={these} />
            </dd>
          </Fragment>
        );
      })}
      {reach?.declared && (
        <>
          <dt className="text-xs leading-5 text-muted-foreground max-sm:col-span-2">Declared by</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere] max-sm:col-span-2">
            {reach.declared.name} · approved by {approverWords(reach.declared.approvedBy)} on {momentDayWords(reach.declared.approvedAt)}
          </dd>
        </>
      )}
    </>
  );
}

/** Hosts by name, in mono, with commas between. */
function Hosts({ hosts }: { hosts: readonly string[] }) {
  return (
    <>
      {hosts.map((host, i) => (
        <span key={host}>
          <span className="font-mono text-xs">{host}</span>
          {i < hosts.length - 1 ? ", " : ""}
        </span>
      ))}
    </>
  );
}

/**
 * A device-code click op's rows (AFK-10223, desk-devicecode): the script it
 * runs and where, a Terraform run's pinned list (AFK-10226), the page its
 * sign-in opens, and every host the run reaches, each by name before
 * Approve (the Security lead's decision 23).
 */
function RunFacts({ clickOp, run }: { clickOp: ClickOp; run: ClickOpRunScript }) {
  const { signsInAt, reaches } = runReach(clickOp);
  return (
    <>
      <dt className="text-xs leading-5 text-muted-foreground">Runs</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">
        <span className="font-mono text-xs">{run.path}</span> in {run.repo}, at <span className="font-mono text-xs">{run.commit.slice(0, 7)}</span>
      </dd>
      {clickOp.terraform && (
        // A Terraform run's pinned list (AFK-10226): the plan applies only where it matches.
        <>
          <dt className="text-xs leading-5 text-muted-foreground">Held to</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-mono text-xs">{clickOp.terraform.expected}</span>, for {clickOp.terraform.target}
          </dd>
        </>
      )}
      {signsInAt && (
        <>
          <dt className="text-xs leading-5 text-muted-foreground">Signs in at</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-mono text-xs">{signsInAt}</span>
          </dd>
        </>
      )}
      <dt className="text-xs leading-5 text-muted-foreground max-sm:col-span-2">Run reaches</dt>
      <dd className="max-sm:col-span-2">
        <Hosts hosts={reaches} />
      </dd>
    </>
  );
}

/** The line under Approve: what pressing it starts, by how the click op signs in. */
function approveNote(clickOp: ClickOp): string {
  if (clickOp.signIn.kind === "screen") {
    return `Approve opens afk's browser at ${clickOp.platform}'s sign-in. You sign in as ${clickOp.account}, and afk does the rest.`;
  }
  if (clickOp.signIn.kind === "device_code") {
    return `Approve shows a code to sign in as ${clickOp.account} with ${clickOp.signIn.provider}, and afk does the rest.`;
  }
  return `Approve lets afk do it as ${clickOp.account}, with a key it already holds.`;
}

type PaneProps = {
  todo: Todo & { clickOp: ClickOp };
  /** Whether the reader may answer it at all: a Member of its product. */
  steers: boolean;
  busy: boolean;
  finding: AskFinding | null;
  onFinding: (finding: AskFinding | null) => void;
  onDone: () => void;
  onCloseAnyway: () => void;
  closing: boolean;
  /** Where Do it myself keeps the answers its steps hold unticked, for Done (AFK-10867). */
  drafts?: RefObject<AskDrafts>;
  /** Where the steps set what saves their outputs before Done (AFK-10868), and the outputs the pane's read carries. */
  saveOutputs?: RefObject<(() => Promise<boolean>) | null>;
  outputs?: AskOutput[];
};

/** A click op on afk's own Settings draws its own pane, which Approve makes the change from (AFK-10224); any other, afk's browser's. */
export default function ClickOpPane(props: PaneProps) {
  const { todo } = props;
  if (todo.clickOp.settings) return <ClickOpSettings todo={todo as Todo & { clickOp: ClickOp & { settings: SettingsWrite } }} steers={props.steers} />;
  return <ClickOpBrowserPane {...props} />;
}

function ClickOpBrowserPane({
  todo,
  steers,
  busy,
  finding,
  onFinding,
  onDone,
  onCloseAnyway,
  closing,
  drafts,
  saveOutputs,
  outputs,
}: PaneProps) {
  const you = useYou();
  const [myself, setMyself] = useState(false);
  const [open, setOpen] = useState(false);
  const [approving, setApproving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // What the last Approve wrote, ahead of the pane's next read.
  const [approvedNow, setApprovedNow] = useState<ClickOp["approved"]>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const clickOp = todo.clickOp;
  const approved = clickOp.approved ?? approvedNow;
  const [runNow, setRunNow] = useState<ClickOpRun | null>(null);
  // Read often while afk's browser may be going, and on nudges alone once its run has ended.
  const [settled, setSettled] = useState(false);
  const runs = useDetail<RunsPayload>(`/api/todos/${encodeURIComponent(todo.ref)}/click-op`, { pollMs: approved && !settled ? 2000 : null });
  // Where the browser goes, and the hash Approve binds it with (AFK-11816).
  const reach = runs.data?.reach ?? null;
  const hash = reach?.hash ?? clickOp.hash;
  const gateKey = clickOpGateKey({ id: todo.id, clickOp: { hash } });
  const gate = useDetail<GatePayload>(`/api/gates?key=${encodeURIComponent(gateKey)}`, { pollMs: approved ? null : 5000 });
  const send = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/approve`, todo.productId);
  const start = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/click-op/start`, todo.productId);
  // The newest run, the one a press just started ahead of the next read.
  const fresh = runs.data?.runs?.[0] ?? null;
  const run = runNow && (!fresh || fresh.startedAt < runNow.startedAt || (fresh.id === runNow.id && fresh.presses.length < runNow.presses.length)) ? runNow : fresh;
  const live = run !== null && (run.state === "starting" || run.state === "signing_in" || run.state === "doing");
  const ended = run !== null && !live;
  useEffect(() => setSettled(ended), [ended]);
  const on = runs.data?.on ?? null;
  // Approve's place: the press, for a person in the group the act needs, and otherwise who it waits for.
  const mayApprove = steers && send !== null && (gate.failure !== null || gate.data?.you?.as != null);
  const youApproved = gate.data?.you?.approved ?? false;
  // Until the gate's first reading is in, nobody is told it waits for someone else; nor is Approve pressed before the hash it sends is read.
  const reading = (gate.data === null && gate.failure === null) || (runs.data === null && runs.failure === null);
  const refusedPlan = reach?.refused ?? null;
  // The list keeps its words for the reader who approved it, and says it plainly to anyone else.
  const mine = approved !== null && (approvedNow !== null || approved.by.id === you?.id);
  const heading = !approved ? "Once it's done" : mine ? "What you approved" : "What was approved";

  const [opening, setOpening] = useState(false);
  /** Open the sign-in, on an approval given before afk's browser could start. */
  async function openSignIn() {
    if (!start) return;
    setOpening(true);
    setRefused(null);
    try {
      const res = await start<{ error?: string; run?: ClickOpRun }>({ body: {} });
      if (!res.ok) setRefused(res.line);
      else if (res.data.run) setRunNow(res.data.run);
      // Starting… stands until the run's read lands (AFK-11246).
      await runs.refresh();
    } finally {
      setOpening(false);
    }
  }

  async function approve() {
    if (!send) return;
    setApproving(true);
    setRefused(null);
    try {
      const res = await send<{ error?: string; todo?: Todo; waiting?: string; run?: ClickOpRun }>({ body: { hash } });
      if (!res.ok) {
        setRefused(res.line);
        return;
      }
      if (res.data.waiting) setWaiting(res.data.waiting);
      if (res.data.todo?.clickOp?.approved) setApprovedNow(res.data.todo.clickOp.approved);
      if (res.data.run) setRunNow(res.data.run);
      await runs.refresh();
    } finally {
      setApproving(false);
    }
  }

  if (myself) {
    return (
      <div className="mt-2 flex flex-col gap-2">
        <ClickOpFacts clickOp={clickOp} heading={heading} reach={reach} />
        <AskSteps todo={todo} onFinding={onFinding} drafts={drafts} saveOutputs={saveOutputs} outputs={outputs} finding={finding} />
        {finding && <AskFindingBanner finding={finding} closing={closing} onCloseAnyway={onCloseAnyway} />}
        {steers && (
          <div role="group" aria-label="What you can do with this click op" className="mt-1 flex flex-wrap items-center gap-1.5">
            <AskDoneButton busy={busy} onDone={onDone} allTicked={allTicked(todo)} />
            <Button size="sm" variant="outline" className="max-sm:min-h-11" onClick={() => setMyself(false)}>
              Let afk do it
            </Button>
          </div>
        )}
      </div>
    );
  }

  const by = approved ? (mine ? "you" : approved.by.name) : null;
  if (approved && run) {
    const withApproval = { ...todo, clickOp: { ...clickOp, approved } };
    return (
      <div className="mt-2 flex flex-col gap-3">
        <ClickOpRunView todo={withApproval} run={run} youId={you?.id ?? null} steers={steers} onMyself={() => setMyself(true)} onChange={() => runs.refresh()} />
        <ClickOpFacts clickOp={clickOp} heading={heading} reach={reach} />
      </div>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-3">
      {approved && (
        <p role="status" className="flex items-start gap-2 rounded-md bg-info-soft px-3 py-2.5 text-sm text-info">
          <CircleCheck aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-semibold">Approved</span> by {by} <span title={momentWords(approved.at)}>at {momentNearWords(approved.at)}</span>.
          </span>
        </p>
      )}
      <ClickOpFacts clickOp={clickOp} heading={heading} reach={reach} />
      <div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-6 items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground max-sm:min-h-11"
        >
          <ChevronRight aria-hidden className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
          Steps · {todo.askSteps?.length ?? 1}
        </button>
        {open && <AskSteps todo={todo} onFinding={onFinding} plain />}
      </div>
      {finding && <AskFindingBanner finding={finding} closing={closing} onCloseAnyway={onCloseAnyway} />}
      <div className="flex flex-col gap-2">
        <div role="group" aria-label="What you can do with this click op" className="flex flex-wrap items-center gap-2">
          {approved && on && steers && start && (
            <Button className="max-sm:min-h-11 max-sm:flex-1" disabled={opening} focusableWhenDisabled onClick={() => void openSignIn()}>
              {opening ? "Starting…" : "Open the sign-in"}
            </Button>
          )}
          {!approved && <ApprovePlace clickOp={clickOp} on={on} refusedPlan={refusedPlan} mayApprove={mayApprove} pressed={{ approving, youApproved, reading }} approve={() => void approve()} />}
          {steers && (
            <Button variant="outline" className="max-sm:min-h-11 max-sm:flex-1" onClick={() => setMyself(true)}>
              Do it myself
            </Button>
          )}
          {!approved && gate.data && <ApprovalCount gate={gate.data} />}
        </div>
        {!approved && <ApproveNotes clickOp={clickOp} on={on} noted={mayApprove && !refusedPlan} waiting={waiting} youApproved={youApproved} gate={gate.data} />}
        <PressRefusal line={refused} />
      </div>
    </div>
  );
}

/** Approve's place before approval: the press, or why there is none (Click ops off, no plan, someone else's group, the group still read). */
function ApprovePlace({
  clickOp,
  on,
  refusedPlan,
  mayApprove,
  pressed,
  approve,
}: {
  clickOp: ClickOp;
  on: boolean | null;
  refusedPlan: string | null;
  mayApprove: boolean;
  pressed: { approving: boolean; youApproved: boolean; reading: boolean };
  approve: () => void;
}) {
  if (on === false) return <p className="text-sm text-muted-foreground">Click ops are off on this AFK</p>;
  if (refusedPlan) return <p className="text-sm text-muted-foreground">afk can&apos;t start a browser for this click op: {afterColon(refusedPlan)}.</p>;
  if (mayApprove) {
    return (
      <Button className="max-sm:min-h-11 max-sm:flex-1" disabled={pressed.approving || pressed.youApproved || pressed.reading} focusableWhenDisabled={pressed.approving} onClick={approve}>
        {pressed.approving ? "Approving…" : "Approve"}
      </Button>
    );
  }
  if (pressed.reading) return <ReadingWords inline>Who may approve it is still being read.</ReadingWords>;
  return <p className="text-sm text-muted-foreground">Waiting for {clickOpApproverWords(clickOp)}</p>;
}

/** The lines under Approve's place before approval: what Approve starts, that Click ops are off, or that it waits for another approver. */
function ApproveNotes({ clickOp, on, noted, waiting, youApproved, gate }: { clickOp: ClickOp; on: boolean | null; noted: boolean; waiting: string | null; youApproved: boolean; gate: GatePayload | null }) {
  const counted = gate ? `${gate.approvals.length} of ${gate.needed} approved` : "";
  return (
    <>
      {noted && on !== false && <p className="text-xs leading-normal text-muted-foreground">{approveNote(clickOp)}</p>}
      {on === false && <p className="text-xs leading-normal text-muted-foreground">afk does a click op only once an Admin at All clients turns Click ops on in Settings. Until then, do it yourself.</p>}
      {(waiting || youApproved) && (
        <p className="text-xs leading-normal text-muted-foreground">
          You approved it. {waiting ?? counted}: it waits for another {clickOpApproverWords(clickOp).replace(/^a /, "")}.
        </p>
      )}
    </>
  );
}
