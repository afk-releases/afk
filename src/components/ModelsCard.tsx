"use client";

import { useState, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { PROVIDER_LABEL, type AccountProvider } from "@/lib/domain/clients";
import { type EffortLevel } from "@/lib/domain/effort";
import { ALTITUDE_JOBS, TODO_SESSION_MODES, type SessionJob } from "@/lib/domain/jobs";
import { type AltitudeJob } from "@/lib/domain/sessions";
import { useDetail } from "@/lib/client-data";
import { effortLevelsOf, type ModelOption } from "@/lib/session-client";
import { dialSourceTail, dialSourceWords, MODELS_ROW_LABEL, type DialSource } from "@/lib/model-dial-words";
import { Separator } from "@/components/ui/separator";
import { effortLabel, type KiroCatalogue, ModelPicker, noModelLabel } from "./SessionChrome";
import Loading from "./Loading";
import Card from "./SettingsCard";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * The Models card: what every session runs on, and what each job runs on
 * instead — at All clients, at a client and at a product (AFK-982).
 *
 * The card exists because the platform default used to be "the last model
 * anyone explicitly chose" — rewritten by every picker choice and every
 * mid-session switch, so switching one session to Fable put the next
 * fortnight of work on Fable (AFK-118). Nothing writes these values now but
 * the rows below.
 *
 * One chain, twice over — the model and, since AFK-116, the effort — walked
 * scope first: **the product's job, then its base, then the client's, then
 * All clients', then whatever the Claude Code CLI picks** (on a Kiro seat's
 * list, the account's default, AFK-8555). The server sends
 * the stored value, what will actually run, where it comes from and what a
 * clear would leave, for every rung of both dials, so this file compares
 * strings and never re-implements either chain — a second copy of the rule
 * in the surface whose whole job is to say what is going to happen is
 * exactly the wrongness this card exists to end. A row left unset says where
 * its value comes from: `from base`, `from Acme Limited`, `from All
 * clients`.
 *
 * At a client or a product, the picker offers only what the client's Claude
 * account can run (a paid account's model map, AFK-839), and a stored model
 * the account can't run is reported on its row and skipped by the chain, as
 * a retired one is everywhere.
 *
 * Its job rows lead with the jobs above a todo — an exploration, an
 * codebase pass (AFK-149), the product-altitude standing roles (AFK-336)
 * and the client-altitude one (AFK-348) — each captioned with what starts
 * it, and a rule parts them from the two a todo has: the same chain, at a
 * different altitude.
 *
 * The effort dial is not a second control: it lives inside the same popup the
 * model picker already opens, and the trigger names both.
 *
 * Read once, not polled: these change only when someone changes them here,
 * and a poll would fight a pick that has just been made. Each pick is written
 * immediately and the write's own response is the refresh — no Save button,
 * no dirty state.
 */

/** The level a card sets: All clients, or one client or product by id. */
export type ModelsLevel = { kind: "all" } | { kind: "client"; id: string } | { kind: "product"; id: string };

/** Where a dial's value came from, as the endpoint says it. */
type RungSource = DialSource;

/**
 * One rung, as the endpoint sends it — two dials, each in both halves, with
 * where each comes from and what this rung's clear would leave.
 */
type Rung = {
  stored: string | null;
  resolved: string | null;
  from: RungSource | null;
  inherited: string | null;
  inheritedFrom: RungSource | null;
  unrunnable: boolean;
  storedEffort: EffortLevel | null;
  resolvedEffort: EffortLevel | null;
  effortFrom: RungSource | null;
  inheritedEffort: EffortLevel | null;
  inheritedEffortFrom: RungSource | null;
};

type ModelSettings = {
  models: ModelOption[];
  /** Where a Kiro account leads All clients' pool, whose seat the list is read from (AFK-8555); null otherwise. */
  kiro?: KiroCatalogue;
  /** What a client's or product's picker offers: the models its account can run. Null at All clients. */
  offered: string[] | null;
  account: { name: string; provider: AccountProvider } | null;
  base: Rung;
  jobs: Record<SessionJob, Rung>;
};

/**
 * What each job above a todo is for, under its row's name
 * (`MODELS_ROW_LABEL`). A todo's Do needs no caption, being a button on the
 * todo under the name its row carries, but nothing anywhere is called
 * Explore, so these rows say what starts one.
 */
const ALTITUDE_JOB_CAPTION: Record<AltitudeJob, string> = {
  explore: "An exploration at product or client altitude — whatever is typed into Explorations.",
  architecture: "What a product's Codebase pass button starts.",
  ux: "What a product's UX pass button starts, where the UX manager is off.",
  verify: "Reviews a Do's change against the product's policies before it lands.",
  click_op: "Does a click op in its own browser once a person approves it.",
  go_ahead: "Answers a Do's plan first, and passes on what it can't settle to the session that filed the todo.",
  conversation: "Reads a conversation someone filed with a team, and records the answers it gave.",
  product_manager: "A standing role, where a product has it on — product goals and the Plan.",
  ux_manager: "A standing role, where a product has it on — the user experience.",
  tech_lead: "A standing role, where a product has it on — coherence and verification.",
  ops_manager: "A standing role, where a product has it on — uptime, supportability, what may be touched and when.",
  security_lead: "A standing role, where a product has it on — secrets, data, dependencies and auth, the security pass and the daily vulnerability watch.",
  delivery_lead: "A standing role, where a product has it on — upkeep's order, incidents, and whether old todos still apply.",
  architect: "A standing role, where a product has it on — the product's shape in three signed views, and the weekly check that they still match the repos.",
};

function isAltitudeJob(job: SessionJob): job is AltitudeJob {
  return (ALTITUDE_JOBS as readonly SessionJob[]).includes(job);
}

function jobLabel(job: SessionJob): string {
  return MODELS_ROW_LABEL[job];
}

function jobCaption(job: SessionJob): string | null {
  if (isAltitudeJob(job)) return ALTITUDE_JOB_CAPTION[job];
  return null;
}

/** The endpoint's own query for a level. */
function levelQuery(level: ModelsLevel): string {
  return level.kind === "all" ? "" : `?${level.kind}=${encodeURIComponent(level.id)}`;
}

/**
 * The Models card at one level. `name` is the level's own name and `parent`
 * the one it inherits from first, for the copy; both are absent at All
 * clients.
 */
export default function ModelsCard({
  level,
  name,
  parent,
}: {
  level: ModelsLevel;
  name?: string;
  parent?: string;
}) {
  const { data, setData, failure } = useDetail<ModelSettings>(`/api/settings/models${levelQuery(level)}`, {
    pollMs: null,
  });

  /**
   * One dial on one rung. `body` carries exactly one of `model` and `effort`
   * — presence is what the endpoint reads to know which is being written, so
   * these two are separate calls rather than one with two optional fields.
   */
  // The rung whose write is out (AFK-4644): its picker reads Saving… and every picker locks until afk answers.
  const [saving, setSaving] = useState<"base" | SessionJob | null>(null);
  // The level's Admin, at the level the body names, as the route's need says; anyone else reads each default in a disabled picker.
  const send = useWrite("PATCH", "/api/settings/models", level);
  // A refused pick reads under the card's rungs (AFK-11246).
  const { failure: pickFailure, saying } = usePressFailure();

  async function pick(job: "base" | SessionJob, model: string | null) {
    await write({ job, model }, "Could not change the model default");
  }

  async function pickEffort(job: "base" | SessionJob, effort: EffortLevel | null) {
    await write({ job, effort }, "Could not change the effort default");
  }

  async function write(body: { job: "base" | SessionJob } & Record<string, unknown>, what: string) {
    if (!send) return;
    setSaving(body.job);
    try {
      const res = await saying(what, send<ModelSettings>({ body: level.kind === "all" ? body : { ...body, [level.kind]: level.id } }));
      if (res.ok) setData(res.data);
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card id="models" label="Models">
      {data ? (
        <Body
          settings={data}
          level={level}
          name={name}
          parent={parent}
          onPick={pick}
          onPickEffort={pickEffort}
          saving={saving}
          may={send !== null}
        />
      ) : (
        <Loading failure={failure} />
      )}
      <PressRefusal line={pickFailure} />
    </Card>
  );
}

function Body({
  settings,
  level,
  name,
  parent,
  onPick,
  onPickEffort,
  saving,
  may,
}: {
  settings: ModelSettings;
  level: ModelsLevel;
  name?: string;
  parent?: string;
  onPick: (job: "base" | SessionJob, model: string | null) => void;
  onPickEffort: (job: "base" | SessionJob, effort: EffortLevel | null) => void;
  /** The rung whose write is out, or null. */
  saving: "base" | SessionJob | null;
  /** Whether this reader may change a default: anyone else reads each in a disabled picker. */
  may: boolean;
}) {
  const { models, offered, account, base, jobs, kiro } = settings;
  const atAll = level.kind === "all";
  // What an unset dial says: Claude Code's default, or on a Kiro seat the family its default runs (AFK-8555).
  const unsetLabel = noModelLabel(kiro);
  // No catalogue means the CLI could not be asked, not that every model is
  // gone: nothing is retired, the stored values still resolve and still run,
  // and there are no display names to render them with.
  const offline = models.length === 0;
  // A narrower level offers only what its client's account can run.
  const choices = offered ? models.filter((m) => offered.includes(m.value)) : models;

  /** What one id is called. Its raw self when there is no catalogue to ask. */
  const nameOf = (id: string) => {
    const known = models.find((m) => m.value === id || m.resolvedModel === id);
    return known ? known.displayName : <span className="font-mono">{id}</span>;
  };

  /** What a rung runs, said out loud — the trigger's label wherever it is not set. */
  const running = (rung: Rung) => (rung.resolved ? nameOf(rung.resolved) : unsetLabel);

  /** Where an inherited value comes from, said from this level, as the click op's pane says it too. */
  const fromWords = (source: RungSource | null) => dialSourceWords(source, level.kind);

  /** This rung's own model is what runs: stored here, offered, and runnable. */
  const isSet = (rung: Rung, job: "base" | SessionJob) =>
    Boolean(
      rung.stored &&
        rung.from &&
        rung.from.level === level.kind &&
        rung.from.base === (job === "base") &&
        rung.resolved === rung.stored,
    );

  /**
   * A trigger's whole label: the model, then the effort, then at most one
   * marker saying where an inherited value comes from — so the card reads
   * top to bottom without opening a popup per row (AFK-116).
   *
   * **One marker per row, not one per dial.** Both dials inherit far more
   * often than either is set, and saying so twice produced
   * `Fable · from base · High from base`, which is worse than saying nothing.
   * The marker names the model's source where the model is inherited, else
   * the effort's; which dial it is about is exact in the popup, where the
   * model carries a tick and an inherited track is half-lit.
   *
   * The effort half is absent where the rung's model has no levels: there is
   * nothing to say, and `· Auto` would be a claim about a dial that does not
   * exist.
   */
  const rungLabel = (rung: Rung, job: "base" | SessionJob) => {
    const set = isSet(rung, job);
    const hasEffort = effortLevelsOf(models, rung.resolved).length > 0;
    // All clients' base inherits from nothing a human can see, so it never
    // carries a marker — an unset base already says "Claude Code's default"
    // outright.
    const marker =
      atAll && job === "base"
        ? undefined
        : !set
          ? fromWords(rung.from)
          : hasEffort && rung.storedEffort === null
            ? fromWords(rung.effortFrom)
            : undefined;
    return (
      <>
        {set ? nameOf(rung.stored!) : running(rung)}
        {hasEffort && (
          <span className="text-muted-foreground"> · {effortLabel(rung.resolvedEffort)}</span>
        )}
        {marker && <span className="text-muted-foreground"> · {marker}</span>}
      </>
    );
  };

  /** The dial a rung's popup carries, sized to whatever model that rung runs. */
  const effortControl = (rung: Rung, job: "base" | SessionJob) => ({
    levels: effortLevelsOf(models, rung.resolved),
    selected: rung.storedEffort,
    inherited: rung.inheritedEffort,
    inheritedFrom: atAll && job === "base" ? undefined : fromWords(rung.inheritedEffortFrom),
    onChange: (effort: EffortLevel | null) => onPickEffort(job, effort),
  });

  /** What this rung's clear leaves running, in words. */
  const inheritedWords = (rung: Rung) => {
    const model = rung.inherited
      ? models.find((m) => m.value === rung.inherited || m.resolvedModel === rung.inherited)?.displayName ?? rung.inherited
      : unsetLabel;
    return `${model}${dialSourceTail(rung.inheritedFrom, level.kind)}`;
  };

  /** The clear option a rung's picker carries. */
  const clearOf = (rung: Rung, job: "base" | SessionJob) =>
    atAll && job === "base"
      ? { label: unsetLabel, onClear: () => onPick(job, null) }
      : atAll
        ? {
            label: "Same as base",
            description: offline ? undefined : `${inheritedWords(rung)} today, and whatever the base becomes`,
            onClear: () => onPick(job, null),
          }
        : {
            label: "Inherit",
            description: offline ? undefined : `${inheritedWords(rung)} today, and whatever that becomes`,
            onClear: () => onPick(job, null),
          };

  /** What a row says under itself where its stored model isn't what runs. */
  const notes = (rung: Rung, job: "base" | SessionJob, who: string) => {
    if (!rung.stored || isSet(rung, job)) return null;
    const instead = rung.resolved ? (
      <>
        {nameOf(rung.resolved)}
        {dialSourceTail(rung.from, level.kind)}
      </>
    ) : (
      unsetLabel
    );
    if (rung.unrunnable && account) {
      return (
        <Warning>
          {account.name} ({PROVIDER_LABEL[account.provider]}) can&rsquo;t run{" "}
          <span className="font-mono">{rung.stored}</span>, so {who} is on {instead} until you pick again or map it.
        </Warning>
      );
    }
    if (offline) return null;
    return (
      <Warning>
        You nominated <span className="font-mono">{rung.stored}</span>, which {kiro ? "the Kiro seat no longer serves" : "the CLI no longer offers"}. {who} is on{" "}
        {instead} until you pick again.
      </Warning>
    );
  };

  /**
   * One job's row: its name and picker, then what starts it where the name
   * does not say, then why its stored model isn't running, if it isn't.
   */
  const jobRow = (job: SessionJob) => {
    const rung = jobs[job];
    const set = isSet(rung, job);
    return (
      <div key={job}>
        {/* Below `sm` the row stacks — on first run every value reads
            "Claude Code's default · from base", which overflows a phone
            on one line. The control is pulled left so its text still
            lines up with the label above it, and held to the card's
            width, so a long label wraps inside it (AFK-8465). */}
        <div className="flex flex-col items-start sm:min-h-8 sm:flex-row sm:items-center sm:gap-2.5">
          <span className="text-sm">{jobLabel(job)}</span>
          <span className="-ml-2 max-w-[calc(100%+0.5rem)] sm:ml-auto sm:max-w-full">
            <ModelPicker
              models={choices}
              selected={set ? rung.stored : null}
              label={saving === job ? "Saving…" : rungLabel(rung, job)}
              filled={set}
              chevron
              wrap
              side="bottom"
              align="end"
              disabled={!may || offline || saving !== null}
              onChange={(value) => onPick(job, value)}
              clear={clearOf(rung, job)}
              effort={effortControl(rung, job)}
            />
          </span>
        </div>
        {jobCaption(job) && <p className="text-2xs text-muted-foreground">{jobCaption(job)}</p>}
        {notes(rung, job, jobLabel(job))}
      </div>
    );
  };

  const baseSet = isSet(base, "base");
  return (
    <>
      <div className="flex flex-col items-start sm:min-h-8 sm:flex-row sm:items-center sm:gap-2.5">
        <span className="text-sm">Base model</span>
        <span className="-ml-2 max-w-[calc(100%+0.5rem)] sm:ml-auto sm:max-w-full">
          <ModelPicker
            models={choices}
            selected={atAll ? base.resolved : baseSet ? base.stored : null}
            label={saving === "base" ? "Saving…" : rungLabel(base, "base")}
            filled={baseSet}
            chevron
            wrap
            side="bottom"
            align="end"
            disabled={!may || offline || saving !== null}
            onChange={(value) => onPick("base", value)}
            clear={clearOf(base, "base")}
            effort={effortControl(base, "base")}
          />
        </span>
      </div>
      {offline && <OfflineNotice kiro={kiro} />}
      <p className="text-xs text-muted-foreground">
        {atAll ? (
          <>
            What every session runs on, and how hard it tries, unless a job below
            sets another, or a client or product sets one in Settings.{" "}
            {kiro ? (
              <>
                Leave either unset and sessions start on the newest Sonnet the Kiro
                seat serves, or on the default {kiro.account} maps.
              </>
            ) : (
              <>
                Leave either unset and sessions start on whatever the Claude Code CLI
                picks.
              </>
            )}{" "}
            A job left unset runs the base.
          </>
        ) : (
          <>
            What every session on {name} runs on, and how hard it tries, unless a
            job below sets another. Anything set here wins over {parent}
            {level.kind === "product" && " and All clients"}, and a row left unset
            shows where the value comes from.
            {account && offered && offered.length < models.length && (
              <> The pickers offer what {account.name} can run.</>
            )}
          </>
        )}{" "}
        Changing a model or the effort inside a session changes that
        conversation only — nothing here moves.
      </p>
      {/* The retirement rule applies at every rung, and the base is the one
          every session reads — so it is reported here exactly as a job is. */}
      {notes(base, "base", "Every job left unset")}
      <Separator className="my-1" />
      {ALTITUDE_JOBS.map((job) => jobRow(job))}
      <Separator className="my-1" />
      {TODO_SESSION_MODES.map((job) => jobRow(job))}
    </>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-1 text-2xs text-warning">
      <TriangleAlert className="mt-px size-3 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function OfflineNotice({ kiro }: { kiro?: KiroCatalogue }) {
  return (
    <Warning>
      {kiro ? <>Couldn&rsquo;t read the model list from Kiro for {kiro.account}.</> : <>Couldn&rsquo;t read the model list from the CLI.</>} What
      is stored is below and still in force; the pickers come back once the list loads.
    </Warning>
  );
}
