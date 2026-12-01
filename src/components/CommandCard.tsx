"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Folder,
  Laptop,
  LoaderCircle,
  Lock,
  TerminalSquare,
} from "lucide-react";
import Loading from "./Loading";
import { failureLine, useDetail } from "@/lib/client-data";
import { useWarmTerminal } from "@/lib/cloud-warm";
import type { CardPress } from "@/lib/card-press";
import { placeOf } from "@/lib/terminal-place";
import { DIDNT_START_IN_TIME, didntStart, followId, openDeadline, openOf, WAITING_FOR_ROOM, useTerminalDrawer, type CloudOpen, type ShellPod } from "./TerminalDrawer";
import type { OpenStep, Shell } from "./terminal-types";
import { FOLDED_BAR } from "./QuestionCard";
import { ScrollRegion } from "./ScrollRegion";
import { useDraft } from "./useDraft";
import { useWrite } from "./useWrite";

/**
 * The run-this-yourself card (AFK-276).
 *
 * A session has handed over a command only you can run — the secret it takes
 * is in your head, or the account is yours — and this card puts it at a
 * prompt in the terminal **without running it**. You read it, edit it, fill in
 * the part the agent must not see, and press Enter. Or you don't, and say so.
 *
 * It sits in `SessionPanel`'s card stack, where `ask_questions` and a
 * permission prompt also land: the call parks on the same pending-permission
 * slot, so the waiting badge, the bell and the phone push are already right.
 * Handed over in a turn you did not start, it is a stored card instead
 * (AFK-890): the same card, with `stored:<id>` for its `requestId`, answered
 * by id rather than by settling a call.
 * What it does NOT share is their chrome — the buttons here are a primary
 * action with two alternatives under it rather than a column of options, which
 * is what the canvas draws and what the shape of the choice actually is.
 *
 * The card never reaches into the terminal. It POSTs the shell itself and
 * hands the id to `openShell` — the drawer at `lg` and up, the phone sheet
 * below it (AFK-275), one call either way — so nothing here knows or cares
 * which of the two is on screen.
 *
 * **What goes back is `ran` and a note, and nothing else, ever.** The point of
 * the card is that what gets typed at that prompt is yours; a card that
 * returned the terminal would be a worse `Bash`.
 *
 * **Done waits for the command to arrive** (AFK-288). Opening a shell returns
 * at once; the text only lands when the shell's line editor announces itself,
 * which is about 1.3s on an idle machine and was measured at fourteen on a
 * loaded one. `ran` is the only thing this card reports, so Done over an empty
 * prompt is the one failure `request_command` cannot absorb — the card shows
 * that it is placing until `shell-host.ts` says the placement landed, and offers
 * nothing to press in the meantime.
 *
 * **On a hub the press is answered at once** (AFK-4624). Making a cold cloud
 * shell outlasts the door's cut, so the card asks for `background: true`,
 * opens the terminal on a tab for the open, and says in the placing row the
 * step the open is at, read from `opens` in the same list. A failed open, or
 * none after four minutes, says so with Place it again. Off a hub there is
 * no terminal, and the press says so (AFK-2282).
 *
 * **On screen, it warms that shell** (AFK-4625): a card on a visible page,
 * folded or not, asks the hub once to make the pod and bring its place's
 * repos up to main (`cloud-warm.ts`), so the press that follows finds them
 * ready, and a press during the warm-up joins it and says its step.
 *
 * **Into the terminal already open at its place** (AFK-6420): where one of
 * the person's own terminals is open at the card's product and repo, Open in
 * terminal places the command there — the drawer's top tab where it is at
 * that place, else the one there opened last — and the links row offers Open
 * in a new terminal. The hub places only while that terminal is free, so a
 * busy one turns the card to waiting for an empty prompt, and the card asks
 * again each time the list says it turned free. The wait lives in the card
 * on screen alone: a card that goes leaves nothing waiting in a terminal.
 *
 * **On a hub with no image for terminals** (AFK-8592) the person has no
 * terminal there: the list says `ownTerminal: false`, and the card draws no
 * Open in terminal, asks for no warm-up, and says to run the command in a
 * terminal on their own computer. Copied, it is the arm of a person without
 * the terminal: Done and Didn't run it, with Copy again alone.
 */

/** The call's input, as the session sent it plus what the surface added. */
export interface CommandInput {
  title: string;
  why: string;
  command: string;
  repo?: string;
  cursor?: number;
  productId: string;
  /** The todo this session is on — the tab's second word and the banner's. */
  ref: string | null;
  /** Off-turn (AFK-7220): what the asker says keeps the act for your own hand, and what it tried first. */
  whyYours?: string;
  tried?: string;
  /** What you do once it has run (AFK-6414): the footer's first row, from before the press to Done. */
  then?: string;
  /** The session asked for what it printed (AFK-6414): the note box says so, and Done asks once. */
  pasteBack?: boolean;
}

/** A live call's input as the card reads it: the tool's `paste_back` is the card's `pasteBack` (AFK-6414). */
export function liveCommandInput(input: unknown): CommandInput {
  const { paste_back: pasteBack, ...rest } = input as Record<string, unknown>;
  return { ...(rest as unknown as CommandInput), ...(pasteBack === true ? { pasteBack: true } : {}) };
}

export default function CommandCard({
  requestId,
  input,
  folded,
  onToggleFold,
  onResolve,
  draftKey = null,
}: {
  requestId: string;
  input: CommandInput;
  /** Where the note is kept while it is typed (AFK-3092); a kept one reopens the note. */
  draftKey?: string | null;
  folded: boolean;
  onToggleFold: () => void;
  /**
   * Settle the parked call: whether it ran, and whatever was typed beside it.
   * The card locks from the press, the pressed button reading "Sending…", and
   * stays locked where the press was `sent`, until it leaves the slot; anything
   * else unlocks it, and the panel says what went wrong (AFK-1566).
   */
  onResolve: (requestId: string, ran: boolean, note: string) => Promise<CardPress>;
}) {
  const { openShell, followOpen, onTop } = useTerminalDrawer();
  /** The shell this command was placed in, once there is one. */
  const [shellId, setShellId] = useState<string | null>(null);
  /** Set by "I won't run it": the footer becomes the note and a Send. */
  const [refusing, setRefusing] = useState(false);
  const [note, setNote] = useState("");
  /** A note kept while refusing reopens that footer, without taking the keyboard to it. */
  const restoredNote = useRef(false);
  /**
   * Set by "Copy command" (AFK-6418): the command went to a terminal of your
   * own, so the card takes the opened layout and offers Done. It lives in the
   * card on screen, and comes back after a reload only with a note typed in it.
   */
  const [copied, setCopied] = useState(false);
  const noteDraft = useDraft(draftKey, (kept) => {
    if (!kept.text) return;
    setNote(kept.text);
    if (kept.extra?.refusing) {
      restoredNote.current = true;
      setRefusing(true);
    } else if (kept.extra?.copied) {
      setCopied(true);
    }
  });
  const typeNote = (text: string) => {
    setNote(text);
    noteDraft.save(text, !text ? undefined : refusing ? { refusing: true } : copied ? { copied: true } : undefined);
  };
  const [problem, setProblem] = useState<string | null>(null);
  /** "Copied" on the copy button for a moment after a press. */
  const [flash, setFlash] = useState(false);
  const [busy, setBusy] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  /** The answer button pressed, while its press is in flight or on its way out. */
  const [pressed, setPressed] = useState<"done" | "notRun" | "send" | null>(null);
  const locked = pressed !== null;
  /**
   * Done pressed once with nothing pasted, where the session asked for what
   * the command printed (AFK-6414): that press sent nothing, and the next
   * sends whatever the box holds.
   */
  const [askedPaste, setAskedPaste] = useState(false);
  const answer = (which: "done" | "notRun" | "send") => {
    if (locked) return;
    if (which === "done" && input.pasteBack && !note.trim() && !askedPaste) {
      setAskedPaste(true);
      return;
    }
    setPressed(which);
    void onResolve(requestId, which === "done", note.trim()).then((result) => {
      if (result !== "sent") setPressed(null);
    });
  };
  const sendingOr = (which: "done" | "notRun" | "send", label: React.ReactNode) =>
    pressed === which ? "Sending…" : label;

  /**
   * The shell list, on the live channel.
   *
   * This was one fetch on arrival and nothing after it: AFK-259 ruled out a
   * poll per open card, when the only thing the list could tell the card was
   * that its shell had gone — which "Place it again" already covers. The
   * landing is a second thing worth hearing about and it is on a human's
   * timescale, and `useDetail` hears it from the nudge `shell-pods/shells.ts` now
   * sends, falling back to a minute rather than to five seconds. The socket
   * is one per page, so an open card is a listener on it and not a connection
   * of its own.
   */
  const { data: terminal, refresh: refreshShells, failure: terminalFailure } = useDetail<{ shells: Shell[]; cloud?: ShellPod; opens?: CloudOpen[]; hub?: boolean; ownTerminal?: boolean }>(
    "/api/terminal",
  );
  const shells = terminal?.shells ?? null;
  /**
   * On a hub the command goes to the person's own terminal, which reaches no
   * Mac (AFK-1124); on a hub with no image for terminals they have none, and
   * run it on their own computer (AFK-8592).
   */
  const hub = terminal?.hub === true;
  const cloud = hub && terminal?.ownTerminal === true;
  const ownComputer = hub && terminal?.ownTerminal === false;
  // On screen, folded or not, the card warms that terminal for its place, so the press is quick (AFK-4625).
  useWarmTerminal(cloud, input.productId, input.repo ?? null);

  /**
   * Adopt the shell this card already has, once, on arrival — you pressed the
   * button on the phone and walked to the desk, or you reloaded. Without it
   * the card would offer to open a second one.
   *
   * The newest carrying this request id, because "Place it again" leaves the
   * one before it alive and it is the latest placement this card is about.
   */
  /**
   * A press on a hub, whose shell is still on its way (AFK-4624): `startedAt`
   * is the server's for this press, `before` the shells this card already
   * had, so the one it adopts is this press's, and `failed` what the problem
   * line says once it has failed or run out of time.
   */
  const [pending, setPending] = useState<{ startedAt: string; before: Set<string>; at: number; failed: boolean } | null>(null);
  /**
   * Waiting for an empty prompt in the terminal open at the card's place
   * (AFK-6420, state F): its id, and whether a press of Place it again began
   * the wait, which another browser's placement of this card does not end.
   */
  const [waiting, setWaiting] = useState<{ shellId: string; again: boolean } | null>(null);
  /**
   * The person's own terminal open at the card's place (states B and F): never
   * a session's, never one that exited or ended, and never one whose agent
   * can't say whether it is free. The drawer's top tab where it is there,
   * else the one there opened last.
   */
  const where = placeOf(input.productId, input.repo ?? null);
  const here = useMemo(() => {
    if (!cloud || !shells) return null;
    const there = shells.filter((s) => s.at === where && typeof s.free === "boolean" && !s.exited && !s.ended && !s.opening);
    return there.find((s) => s.id === onTop) ?? there.at(-1) ?? null;
  }, [cloud, shells, where, onTop]);
  const open = pending ? openOf(terminal?.opens, { id: requestId, startedAt: pending.startedAt }) : null;

  useEffect(() => {
    if (shellId !== null || pending || !shells) return;
    const mine = shells.findLast((s) => s.requestId === requestId || s.placedFor?.includes(requestId));
    if (mine) {
      setShellId(mine.id);
      return;
    }
    // Pressed before a reload, and still opening: follow it again.
    const under = terminal?.opens?.find((o) => o.id === requestId && !o.shellId && !o.failed);
    if (under) setPending({ startedAt: under.startedAt, before: new Set(), at: Date.now(), failed: false });
  }, [shells, shellId, pending, requestId, terminal?.opens]);

  // This press's shell, once listed; or its failure, in words.
  useEffect(() => {
    if (!pending || pending.failed || !shells) return;
    const mine = shells.findLast((s) => s.requestId === requestId && !pending.before.has(s.id));
    if (mine) {
      setShellId(mine.id);
      setPending(null);
      return;
    }
    if (open?.failed) {
      setProblem(didntStart(open.failed));
      setPending({ ...pending, failed: true });
    }
  }, [pending, shells, open, requestId]);

  // When the list last showed this press waiting for room (AFK-8997), which lasts until another person's terminal ends.
  const [roomAt, setRoomAt] = useState<number | null>(null);
  useEffect(() => {
    if (open?.step?.kind === "room") setRoomAt(Date.now());
  }, [open]);

  // `ensurePod` gives up at three minutes; a takeover loses the open, so four, after any wait for room, is the card's own limit.
  useEffect(() => {
    if (!pending || pending.failed) return;
    const timer = setTimeout(() => {
      setProblem(DIDNT_START_IN_TIME);
      setPending((p) => (p && p.startedAt === pending.startedAt ? { ...p, failed: true } : p));
    }, Math.max(0, openDeadline(pending.at, roomAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, roomAt]);

  /** Null once the server has lost it, which is what "Place it again" is for. */
  const shell = shellId && shells ? (shells.find((s) => s.id === shellId) ?? null) : null;

  /**
   * Which shell the command actually reached the prompt in.
   *
   * Latched by id rather than read live, for the two ways the answer would
   * otherwise go backwards: the shell can be closed from another browser after
   * the placement landed, and "Place it again" opens a second one that starts
   * placing all over again. A shell that exits before its line editor ever
   * spoke never lands here at all, and Done stays off it — the command did not
   * reach a prompt, so there is nothing to have run.
   */
  const [landedIn, setLandedIn] = useState<string | null>(null);
  useEffect(() => {
    if (shell && !shell.placing) setLandedIn(shell.id);
  }, [shell]);
  const landed = shellId !== null && landedIn === shellId;
  // The terminal is an Admin's at All clients, as POST /api/terminal's need says: anyone else copies the command,
  // as everyone does on a hub with no terminal of theirs (AFK-8592).
  const terminalSend = useWrite("POST", "/api/terminal", { kind: "all" });
  /**
   * Open in terminal and its links are drawn only where the person may open one, and has one to open:
   * which, and whether this command is placed already, only the shells say (AFK-8507).
   */
  const shellsRead = terminal !== null;
  const openable = terminalSend !== null && shellsRead && !ownComputer;

  /** The body every placement sends, wherever it goes. */
  const placing = useMemo(
    () => ({
      productId: input.productId,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.ref ? { note: `for ${input.ref}` } : {}),
      place: input.command,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      requestId,
      placedBy: input.ref,
    }),
    [input, requestId],
  );

  /** A new terminal at the card's place, with the command placed in it: the card on main's press. */
  const openNew = useCallback(async () => {
    if (!terminalSend) return;
    setProblem(null);
    setWaiting(null);
    setBusy(true);
    try {
      const reply = await terminalSend<{ shell?: Shell; open?: CloudOpen }>({ body: { ...placing, background: true } });
      if (!reply.ok) {
        setProblem(reply.line ?? "the terminal would not start");
        return;
      }
      const { shell: opened, open: started } = reply.data;
      if (started) {
        // The shells this card has now are a press before this one's.
        const before = new Set((shells ?? []).filter((s) => s.requestId === requestId).map((s) => s.id));
        setShellId(null);
        setPending({ startedAt: started.startedAt, before, at: Date.now(), failed: false });
        followOpen(started, { label: input.repo ?? "workspace", note: input.ref ? `for ${input.ref}` : null });
        void refreshShells();
        return;
      }
      if (!opened) {
        setProblem("the terminal would not start");
        return;
      }
      setShellId(opened.id);
      openShell(opened.id);
      // The POST nudges, so this is belt and braces — but the card's whole
      // state hangs off seeing this shell, and a channel that is down would
      // otherwise cost it up to five seconds of saying nothing.
      void refreshShells();
    } catch (e) {
      setProblem(await failureLine(e));
    } finally {
      setBusy(false);
    }
  }, [terminalSend, placing, input, requestId, openShell, followOpen, refreshShells, shells]);

  /** One placement into the terminal open at the card's place in flight, so a wait asks once per turn to free. */
  const asking = useRef(false);
  /**
   * The command into a terminal already open (AFK-6420): placed, the card
   * shows it placed there; busy, it waits for an empty prompt; gone, it opens
   * a new terminal at its place, as a wait whose terminal closes does.
   */
  const placeInto = useCallback(
    async (shellId: string, again: boolean) => {
      if (!terminalSend || asking.current) return;
      asking.current = true;
      setProblem(null);
      setBusy(true);
      try {
        const reply = await terminalSend<{ shell?: Shell; busy?: boolean; gone?: boolean }>({
          body: { ...placing, into: shellId, ...(again ? { again: true } : {}) },
        });
        if (reply.ok && reply.data.shell) {
          setWaiting(null);
          setPending(null);
          setShellId(shellId);
          openShell(shellId);
          void refreshShells();
          return;
        }
        if (reply.data?.busy) {
          setWaiting((w) => (w?.shellId === shellId ? w : { shellId, again }));
          openShell(shellId);
          return;
        }
        if (reply.data?.gone) {
          asking.current = false;
          await openNew();
          return;
        }
        setProblem(reply.line ?? "the terminal would not take the command");
      } catch (e) {
        setProblem(await failureLine(e));
      } finally {
        asking.current = false;
        setBusy(false);
      }
    },
    [terminalSend, placing, openShell, refreshShells, openNew],
  );

  /** Open in terminal, and Place it again: into the terminal open at the card's place where there is one (AFK-6420). */
  const place = useCallback(
    async (again = false) => {
      if (here) await placeInto(here.id, again);
      else await openNew();
    },
    [here, placeInto, openNew],
  );

  // How the wait ends (AFK-6394's plan, *How F ends*): the terminal turns free
  // and the command lands; another browser placed this card there first; or
  // the terminal exits or closes, and a new one opens at the card's place.
  useEffect(() => {
    if (!waiting || !shells) return;
    const target = shells.find((s) => s.id === waiting.shellId);
    if (!target || target.exited || target.ended) {
      void openNew();
      return;
    }
    if (!waiting.again && target.placedFor?.includes(requestId)) {
      setWaiting(null);
      setShellId(target.id);
      return;
    }
    if (target.free) void placeInto(target.id, waiting.again);
  }, [waiting, shells, requestId, openNew, placeInto]);

  const copy = useCallback(async () => {
    // Copied or not, the person now has the command in hand: the card turns
    // to its copied state either way, and the problem line says how to copy.
    setCopied(true);
    try {
      await navigator.clipboard.writeText(input.command);
      setProblem(null);
      setFlash(true);
      setTimeout(() => setFlash(false), 1500);
    } catch {
      // Needs a secure context, which the tailnet origin gives and a plain
      // http:// LAN address did not. Say so rather than appearing to work.
      setProblem("the clipboard is not available here — select the command and copy it");
    }
  }, [input.command]);

  // The note is the point of the refusal footer, so it takes focus with it.
  useEffect(() => {
    if (refusing && restoredNote.current) {
      restoredNote.current = false;
      return;
    }
    if (refusing) noteRef.current?.focus();
  }, [refusing]);

  if (folded) {
    return (
      <button
        type="button"
        onClick={onToggleFold}
        aria-expanded={false}
        className={FOLDED_BAR}
      >
        <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-warning" />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-bold">Run this yourself</span>
          <span className="truncate text-xs text-muted-foreground">{input.title}</span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 text-sm font-bold text-primary">
          Open
          <ChevronUp className="size-4" />
        </span>
      </button>
    );
  }

  const opened = shellId !== null || pending !== null || waiting !== null;
  /** The card has introduced itself: the why and the lines under the command go. */
  const past = opened || copied;
  const answers = (
    <div className="flex gap-2">
      <button
        onClick={() => answer("done")}
        disabled={locked}
        className={`${CARD_BUTTON} flex-1 ${CARD_PRIMARY} ${CARD_LOCKED}`}
      >
        {sendingOr("done", "Done")}
      </button>
      <button
        onClick={() => answer("notRun")}
        disabled={locked}
        className={`${CARD_BUTTON} flex-1 ${CARD_PLAIN} ${CARD_LOCKED}`}
      >
        {sendingOr("notRun", <>Didn&apos;t run it</>)}
      </button>
    </div>
  );
  /**
   * The step after the run (AFK-6414), the footer's first row in every state
   * but refusing: the why goes once the terminal opens, and the footer is
   * what stays in sight while the command runs.
   */
  const thenRow = input.then ? <p className="text-sm break-words text-foreground">{input.then}</p> : null;
  /** Where the session asked for a paste, the box beside Done says what goes in it. */
  const noteLabel = input.pasteBack ? "What it printed" : undefined;
  return (
    <div className="flex max-h-[60dvh] min-h-0 flex-col overflow-hidden rounded-lg border border-[#cba6f799] bg-secondary p-2.5 lg:max-h-[62vh]">
      <button
        type="button"
        onClick={onToggleFold}
        aria-expanded
        className="-mx-2.5 -mt-2.5 mb-1 flex h-11 shrink-0 items-center gap-2 px-2.5 text-left outline-none hover:brightness-110 lg:h-7"
      >
        <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-warning" />
        <span className="truncate text-sm font-bold">Run this yourself</span>
        {opened ? (
          <span className="shrink-0 text-2xs text-muted-foreground">in the terminal</span>
        ) : copied ? (
          <span className="shrink-0 text-2xs text-muted-foreground">copied</span>
        ) : null}
        <span className="ml-auto shrink-0 text-primary">
          <ChevronDown className="size-4" />
        </span>
      </button>

      <ScrollRegion label="Run this yourself" className="mb-2 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        <p className="text-sm font-bold break-words">{input.title}</p>
        {/* The why and the two lines under the command are the card introducing
            itself. Once the terminal is open you have read them, and what is
            left to decide is the two buttons — so they go, and so they do
            once the command is copied. */}
        {!past && (
          <p className="text-xs leading-relaxed break-words text-muted-foreground">{input.why}</p>
        )}
        {!past && input.whyYours && (
          <p className="text-xs leading-relaxed break-words text-muted-foreground">Why it&apos;s yours: {input.whyYours}</p>
        )}
        {!past && input.tried && (
          <p className="text-xs leading-relaxed break-words text-muted-foreground">Tried first: {input.tried}</p>
        )}
        <ScrollRegion as="pre" label="Command" className="max-h-40 shrink-0 overflow-y-auto rounded border border-border bg-card px-2 py-1.5 font-mono text-xs break-words whitespace-pre-wrap">
          {input.command}
        </ScrollRegion>
        {!past && input.repo && (
          <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <Folder className="size-3 shrink-0" />
            <span className="truncate font-mono">{input.repo}</span>
          </p>
        )}
        {!past && cloud && (
          <p className="flex items-start gap-1.5 text-2xs text-muted-foreground">
            <Cloud className="mt-px size-3 shrink-0" />
            <span>It runs in your terminal, which reaches no Mac.</span>
          </p>
        )}
        {!past && ownComputer && (
          <p className="flex items-start gap-1.5 text-2xs text-muted-foreground">
            <Laptop className="mt-px size-3 shrink-0" />
            <span>Run it in a terminal on your own computer.</span>
          </p>
        )}
        {!past && (
          <p className="flex items-start gap-1.5 text-2xs text-muted-foreground">
            <Lock className="mt-px size-3 shrink-0" />
            <span>The session is told Done or Didn&apos;t. It never sees the terminal.</span>
          </p>
        )}
      </ScrollRegion>

      {problem && (
        <p className="mb-2 shrink-0 rounded bg-warning-soft px-2 py-1.5 text-2xs text-warning">
          {problem}
        </p>
      )}
      {/* Always in the page, so a screen reader hears the ask when it fills. */}
      <div role="status" className="shrink-0">
        {askedPaste && !note.trim() && !refusing && (
          <p className="mb-2 rounded bg-warning-soft px-2 py-1.5 text-2xs text-warning">
            Paste what the command printed below, or press Done again if there&apos;s nothing to paste.
          </p>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-2">
        {refusing ? (
          <>
            <p className="text-2xs text-muted-foreground">
              Telling the session you won&apos;t run it. Say why, if it would help.
            </p>
            <NoteBox value={note} onChange={typeNote} boxRef={noteRef} disabled={locked} />
            <div className="flex gap-2">
              <button
                onClick={() => answer("send")}
                disabled={locked}
                className={`${CARD_BUTTON} flex-1 ${CARD_PRIMARY} ${CARD_LOCKED}`}
              >
                {sendingOr("send", "Send")}
              </button>
              <button
                onClick={() => setRefusing(false)}
                disabled={locked}
                className={`${CARD_BUTTON} flex-1 ${CARD_PLAIN} ${CARD_LOCKED}`}
              >
                Back
              </button>
            </div>
          </>
        ) : opened ? (
          <>
            {thenRow}
            {/* The one row that changes while the command is on its way, and
                it is a swap rather than an insertion: the note box and the
                links below hold their place, so nothing under your thumb
                moves when the buttons arrive. */}
            {waiting ? (
              <p className="flex min-h-11 items-center justify-center gap-2 text-center text-xs text-muted-foreground lg:min-h-8">
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
                Waiting for an empty prompt: let what&apos;s running finish or exit it, or press Ctrl-C.
              </p>
            ) : pending ? (
              pending.failed ? null : (
                <p className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground lg:min-h-8">
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
                  {startingWords(open?.step ?? null)}
                </p>
              )
            ) : landed ? (
              answers
            ) : (
              <p className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground lg:min-h-8">
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
                Putting it at the prompt&hellip;
              </p>
            )}
            <NoteBox value={note} onChange={typeNote} disabled={locked} label={noteLabel} />
            <p className={LINKS_ROW}>
              <button onClick={() => openShell(waiting?.shellId ?? shellId ?? followId(requestId))} className={CARD_LINK}>
                Show the terminal
              </button>
              {openable && waiting ? (
                <>
                  <span aria-hidden>·</span>
                  <button onClick={() => void openNew()} disabled={busy || locked} className={CARD_LINK}>
                    Open in a new terminal
                  </button>
                </>
              ) : openable && (
                <>
                  <span aria-hidden>·</span>
                  {/* A shell can exit, or be closed from another browser, while
                      this card is still parked. The command, the repo and the
                      cursor are here and nowhere else, so this is where placing it
                      again has to live. */}
                  <button onClick={() => void place(true)} disabled={busy || locked} className={CARD_LINK}>
                    Place it again
                  </button>
                </>
              )}
            </p>
          </>
        ) : copied ? (
          <>
            {/* Copied (AFK-6418): the opened card's layout, so Done sits where
                Open in terminal was, never under a second tap on Copy. */}
            {thenRow}
            {answers}
            <NoteBox value={note} onChange={typeNote} disabled={locked} label={noteLabel} />
            <p className={LINKS_ROW}>
              <button onClick={() => void copy()} disabled={locked} className={CARD_LINK}>
                {flash ? "Copied" : "Copy again"}
              </button>
              {openable && (
                <>
                  <span aria-hidden>·</span>
                  <button onClick={() => void place()} disabled={busy || locked} className={CARD_LINK}>
                    Open in terminal
                  </button>
                </>
              )}
            </p>
          </>
        ) : (
          <>
            {thenRow}
            {/* Until the shells answer, Loading… stands where Open in terminal goes, for whoever it could be drawn for. */}
            {terminalSend !== null && !shellsRead && (
              <Loading failure={terminalFailure} name="Your terminals" className="flex min-h-11 items-center justify-center text-center text-xs lg:min-h-8" />
            )}
            {openable && (
              <button
                onClick={() => void place()}
                disabled={busy}
                className={`${CARD_BUTTON} ${CARD_PRIMARY} flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50`}
              >
                <TerminalSquare className="size-3.5" />
                Open in terminal
              </button>
            )}
            <div className="flex gap-2">
              <button onClick={() => void copy()} className={`${CARD_BUTTON} flex-1 ${CARD_PLAIN} flex items-center justify-center gap-1.5`}>
                <Copy className="size-3.5" />
                Copy command
              </button>
              <button onClick={() => setRefusing(true)} className={`${CARD_BUTTON} flex-1 ${CARD_PLAIN}`}>
                I won&apos;t run it
              </button>
            </div>
            {/* State B (AFK-6420): a terminal is open at the card's place, and
                Open in terminal goes there; this is the way to a fresh one. */}
            {openable && here && (
              <p className={LINKS_ROW}>
                <button onClick={() => void openNew()} disabled={busy} className={CARD_LINK}>
                  Open in a new terminal
                </button>
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** The placing row while a person's terminal starts on a hub, in the words of AFK-4617's plan. */
function startingWords(step: OpenStep | null): React.ReactNode {
  if (!step) return <>Starting your terminal&hellip;</>;
  if (step.kind === "pod") return <>Setting up your terminal&hellip;</>;
  if (step.kind === "room") return <>{WAITING_FOR_ROOM}</>;
  if (step.kind === "repo") return <>Bringing {step.repo} up to main&hellip;</>;
  return <>Opening your terminal&hellip;</>;
}

/**
 * What the session hears in your own words, on any of the three ways out.
 *
 * Optional everywhere and labelled so: the card's job is to be answerable in
 * one press, and a note that read as required would make every Done into two.
 */
function NoteBox({
  value,
  onChange,
  boxRef,
  disabled = false,
  label = "Anything the session should know (optional)",
}: {
  value: string;
  onChange: (value: string) => void;
  boxRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** An answer is in flight: what was typed has gone with it. */
  disabled?: boolean;
  /** *What it printed* where the session asked for a paste (AFK-6414). */
  label?: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
      {label}
      {/* One row that grows as you type, not two that sit empty. The canvas
          draws it both ways and the difference is which board: two rows on
          the card-states board, one on the board where the terminal drawer is
          open — which is every time you are actually looking at this, and
          330px of the panel is the drawer's. */}
      <textarea
        ref={boxRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        rows={1}
        className="field-sizing-content max-h-24 w-full resize-none rounded border border-transparent bg-transparent px-2 py-1.5 text-sm text-foreground shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] outline-none focus:border-primary"
      />
    </label>
  );
}

/**
 * The card's own buttons. Deliberately not `PermissionCard`'s `CARD_BUTTON`,
 * which is a full-width left-aligned option row: what this card offers is one
 * action with alternatives beside it, and the canvas draws it centred and in
 * pairs. Same heights, though — 44pt below `lg`, per the house rule.
 */
const CARD_BUTTON =
  "min-h-11 rounded px-2 py-1.5 text-center text-sm outline-none cursor-pointer transition-colors lg:min-h-8";
const CARD_PRIMARY = "bg-primary font-bold text-primary-foreground hover:brightness-110";
const CARD_PLAIN = "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:brightness-110";
const CARD_LOCKED = "disabled:cursor-not-allowed disabled:opacity-50";
/** The links row under the buttons: it wraps between links, never inside one. */
const LINKS_ROW = "flex flex-wrap items-center justify-center gap-x-2 text-xs text-muted-foreground";
/** A link in that row, its box 44pt tall below `lg` as every target is (AFK-6418). */
const CARD_LINK =
  "min-h-11 whitespace-nowrap py-1 underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground disabled:opacity-50 lg:min-h-0";
