"use client";

import { useSight } from "./SightProvider";
import { adminAll } from "@/lib/sight";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Plus, TerminalSquare, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import TerminalKeyBar from "./TerminalKeyBar";
import { control, keySequence, type BarKey } from "./terminal-keys";
import TerminalView, { type Connection, type TerminalHandle } from "./TerminalView";
import PlacedBanner from "./PlacedBanner";
import { useKeyboardInset } from "./keyboard-inset";
import { Banner, LeftAlone, ListFailed, NoOwnTerminal, Opening, describeConnection, noOwnTerminalHere, useTerminal, useTerminalDrawer } from "./TerminalDrawer";
import type { Shell } from "./terminal-types";
import { splitNote } from "@/lib/terminal-note-words";

/**
 * The terminal on a phone: the whole screen, with the keys iOS does not have
 * along the bottom (AFK-275).
 *
 * Below `lg` the drawer's shape does not survive contact. A bar along the
 * bottom edge of a 390pt screen is a terminal four lines tall once the
 * keyboard is up, tabs with a hover-revealed close are tabs you cannot close,
 * and xterm.js on iOS has no esc, tab, ctrl or arrows at all. So the terminal
 * takes the screen: shells as pills, one banner, and a key bar that rides the
 * `visualViewport` so it sits on top of the keyboard rather than under it.
 *
 * It covers the tab bar, because the key bar and the tab bar cannot both own
 * the bottom edge, and the chevron in its own header is the way out. It takes
 * no history entry: it is mounted once in the root layout and lives above
 * every page, the way the drawer does at `lg`, and a pushed entry there has
 * to be unwound on every route change to avoid a back button that does
 * nothing.
 *
 * It keeps no state of its own beyond the keys. The shells, which one is on
 * top, the connection and the standing fault are the provider's in
 * `TerminalDrawer.tsx`, so this and the drawer are two ways of drawing one
 * terminal rather than two terminals.
 */

/** The terminal is an Admin at All clients' alone (AFK-1039): nobody else's page draws it. */
export default function TerminalSheet() {
  return adminAll(useSight()) ? <TerminalSheetBody /> : null;
}

function TerminalSheetBody() {
  const {
    open,
    setOpen,
    wide,
    shells,
    cloud,
    hub,
    canStartHere,
    active,
    setActive,
    connection,
    setConnection,
    problem,
    setProblem,
    listProblem,
    startHere,
    refresh,
    closeShell,
    markGone,
  } = useTerminal();

  const handle = useRef<TerminalHandle | null>(null);
  const [ctrl, setCtrl] = useState(false);
  // The armed flag is read from inside `onData`, which is registered once per
  // shell — a state read there would be the one from the render that
  // registered it, which is always the unarmed one.
  const armed = useRef(false);
  /** Said once, about the last thing you pressed. Not the standing `problem`. */
  const [notice, setNotice] = useState<string | null>(null);
  const [canPaste, setCanPaste] = useState(false);
  const viewport = useKeyboardInset();

  // Detected rather than inferred from the origin: `http://127.0.0.1` is a
  // secure context too, so the key may well work when reached from the Mac.
  useEffect(() => {
    setCanPaste(typeof navigator.clipboard?.readText === "function");
  }, []);

  const disarm = useCallback(() => {
    if (!armed.current) return;
    armed.current = false;
    setCtrl(false);
  }, []);

  /**
   * What the software keyboard produced, on its way to the pty. Unarmed this
   * is the identity; armed it is one keystroke's worth of ctrl, and then ctrl
   * is spent.
   */
  const transformInput = useCallback(
    (data: string) => {
      setNotice(null);
      if (!armed.current) return data;
      disarm();
      return control(data);
    },
    [disarm],
  );

  const onKey = useCallback(
    (key: BarKey) => {
      setNotice(null);
      if (key === "ctrl") {
        armed.current = !armed.current;
        setCtrl(armed.current);
        return;
      }
      const was = armed.current;
      disarm();
      handle.current?.send(keySequence(key, was));
    },
    [disarm],
  );

  const onPaste = useCallback(async () => {
    setNotice(null);
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      // Safari's own paste callout is a step, not a failure — this is a
      // refusal, or a permission the browser will not give.
      setNotice("Could not read the clipboard.");
      return;
    }
    if (!text) {
      setNotice("The clipboard is empty.");
      return;
    }
    disarm();
    handle.current?.paste(text);
  }, [disarm]);

  // `wide` is null until the width has been read, and false is this sheet's.
  if (wide !== false) return null;
  if (!open) return null;

  const current = shells?.find((s) => s.id === active) ?? null;
  const [tone, word] = describeConnection(current, connection);
  // Nothing to connect to and no keys to press, on a hub with no terminal of the person's own (AFK-8592).
  const none = noOwnTerminalHere(shells, canStartHere);

  return (
    <section
      aria-label="Terminal"
      className="fixed inset-x-0 z-50 flex flex-col bg-background"
      // Sized to the *visual* viewport, not the layout one: that is the whole
      // of sitting on top of the iOS keyboard rather than behind it.
      style={
        viewport
          ? { top: viewport.top, height: viewport.height }
          : { top: 0, bottom: 0 }
      }
    >
      <header className="flex h-13 shrink-0 items-center gap-1 border-b border-border bg-card px-1">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Hide the terminal"
          className="shrink-0 text-muted-foreground"
          onClick={() => setOpen(false)}
        >
          <ChevronDown />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <span className="truncate text-sm font-semibold">Terminal</span>
          {!none && (
            <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <span className={`size-[7px] shrink-0 rounded-full ${tone}`} aria-hidden />
              {word}
            </span>
          )}
        </div>
        {canStartHere && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="New terminal"
            className="shrink-0 text-muted-foreground"
            onClick={startHere}
          >
            <Plus />
          </Button>
        )}
      </header>

      {/* Pills rather than tabs: a phone has no hover, so a tab's close
          button would be a control you cannot reach. The close lives on the
          pill that is already selected, where a mis-tap only switches shell.

          One shell gets no row at all. A row of one names the shell you are
          already looking at and takes 60pt of a screen that has four lines of
          terminal left once the keyboard is up; the way to be rid of that
          shell is `exit`, which is also how you would have done it. A
          refused one has no shell to exit, so its pill is how it closes
          (AFK-1603). */}
      {((shells?.length ?? 0) > 1 || Boolean(current?.opening?.refused)) && (
        <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-3 py-2">
          {(shells ?? []).map((shell) => (
            <Pill
              key={shell.id}
              shell={shell}
              active={shell.id === active}
              connection={connection}
              onSelect={() => setActive(shell.id)}
              onClose={() => void closeShell(shell)}
            />
          ))}
        </div>
      )}

      {problem && <p className="shrink-0 bg-warning-soft px-3.5 py-2 text-xs text-warning">{problem}</p>}
      <ListFailed failure={listProblem} />
      {notice && (
        <p className="shrink-0 px-3.5 py-2 text-xs text-muted-foreground">{notice}</p>
      )}
      {/* Under the pills, over the connection banner, which is where the
          canvas draws it: what a session placed, and that it has not run. */}
      {current && <PlacedBanner shell={current} />}
      {current && (
        <Banner shell={current} hub={Boolean(hub)} connection={connection} problem={problem} onNew={canStartHere ? startHere : null} />
      )}
      {current && <Opening shell={current} cloud={cloud} />}
      {none && <NoOwnTerminal />}
      {current && <LeftAlone shell={current} />}

      <div className="min-h-0 flex-1">
        {(shells ?? []).filter((shell) => !shell.opening).map((shell) => (
          <TerminalView
            key={shell.id}
            shellId={shell.id}
            hidden={shell.id !== active}
            frozen={Boolean(shell.ended) || Boolean(shell.exited)}
            handle={handle}
            transformInput={transformInput}
            onConnection={setConnection}
            onProblem={setProblem}
            onExited={() => void refresh()}
            onGone={(afterDrop) => markGone(shell.id, afterDrop)}
          />
        ))}
      </div>

      {!none && (
        <TerminalKeyBar
          ctrl={ctrl}
          canPaste={canPaste}
          keyboard={viewport?.keyboard ?? false}
          onPaste={() => void onPaste()}
          onKey={onKey}
        />
      )}
    </section>
  );
}

/** One shell, as a 44pt pill. */
function Pill({
  shell,
  active,
  connection,
  onSelect,
  onClose,
}: {
  shell: Shell;
  active: boolean;
  connection: Connection;
  onSelect: () => void;
  onClose: () => void;
}) {
  const live = !shell.exited && !shell.ended && !shell.opening && (!active || connection === "connected");
  const { tab } = splitNote(shell.note);
  // As the drawer's tab does: the pill on top is in sight.
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);
  return (
    <span
      ref={ref}
      className={`flex h-11 shrink-0 items-center gap-2 rounded-lg border pr-1 pl-3 text-xs ${
        active
          ? "border-primary bg-primary-soft text-foreground"
          : "border-border text-muted-foreground"
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        data-usage="Pick a shell"
        className="flex h-full min-w-0 items-center gap-2 outline-none"
      >
        <span
          aria-hidden
          className={`size-[7px] shrink-0 rounded-full ${live ? "bg-primary" : "bg-muted-foreground/50"}`}
        />
        <span className="max-w-32 truncate font-mono">{shell.label}</span>
        {tab && (
          <span className="max-w-24 truncate text-muted-foreground">{tab}</span>
        )}
      </button>
      {active ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Close ${shell.label}`}
          data-usage="Close a shell"
          className="shrink-0 text-muted-foreground"
          onClick={onClose}
        >
          <X />
        </Button>
      ) : (
        <span className="w-2" />
      )}
    </span>
  );
}

/**
 * The phone's way in, in the page header beside the limit gauge.
 *
 * Below `md` there is no nav rail to hang anything off, and the tab bar's
 * six tabs already fill a 320pt screen. The header is the one surface on every page with a thumb's width
 * to spare, and it is where you already look for the app's own controls.
 *
 * Shown by CSS rather than by reading the width in JavaScript — the drawer
 * has to do that to keep xterm.js off a phone, but a button costs nothing,
 * and a button that appears a frame after hydration moves the title under
 * your thumb.
 */
export function TerminalHeaderButton({ className = "" }: { className?: string }) {
  const { open, setOpen } = useTerminalDrawer();
  const ownsAll = adminAll(useSight());
  if (!ownsAll) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      title="Terminal"
      aria-label="Terminal"
      aria-pressed={open}
      className={`shrink-0 text-muted-foreground hover:text-foreground ${className}`}
      onClick={() => setOpen(!open)}
    >
      <TerminalSquare />
    </Button>
  );
}
