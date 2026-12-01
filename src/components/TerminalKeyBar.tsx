"use client";

import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { BarKey } from "./terminal-keys";

/**
 * The keys an iOS keyboard does not have, on a bar that sits on top of the
 * one it does (AFK-275).
 *
 * xterm.js on a phone gets the software keyboard and nothing else: no esc, no
 * tab, no ctrl, no arrows. Every one of them is load-bearing at a prompt —
 * ctrl-C is how you stop something, tab is how you finish a path, and the
 * arrows are how you get back into the middle of a command somebody placed
 * there for you. So they are drawn.
 *
 * Nothing here goes through the DOM: a key puts its bytes on the websocket
 * directly, so the bar works with the keyboard down as well as up. What it
 * must not do is *take* the focus, or iOS dismisses the keyboard under you —
 * hence `preventDefault` on every mousedown, which is the whole of that fix.
 *
 * Eight keys at 44pt do not fit a 390pt phone, let alone a 320pt one, so the
 * row scrolls. The order is the order of need: Paste, esc, tab and ctrl are
 * leftmost and always on screen, and it is an arrow that goes over the edge.
 */

const ARROWS: { key: BarKey; label: string; icon: typeof ArrowLeft }[] = [
  { key: "left", label: "Left", icon: ArrowLeft },
  { key: "right", label: "Right", icon: ArrowRight },
  { key: "up", label: "Up", icon: ArrowUp },
  { key: "down", label: "Down", icon: ArrowDown },
];

export default function TerminalKeyBar({
  ctrl,
  canPaste,
  keyboard,
  onPaste,
  onKey,
}: {
  /** ctrl is armed: it is lit, and the next key is a control sequence. */
  ctrl: boolean;
  /**
   * This browser can read the clipboard at all. Where it cannot — an
   * insecure origin, so no `navigator.clipboard` — the key is not drawn:
   * a control that can only ever refuse should not hold 64pt of this row.
   */
  canPaste: boolean;
  /** The software keyboard is up, and the home indicator is behind it. */
  keyboard: boolean;
  onPaste: () => void;
  onKey: (key: BarKey) => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Terminal keys"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-border bg-card px-2 py-1.5"
      // Padded for the home indicator only when the keyboard is down. With it
      // up, that strip is the keyboard's and the padding would be a gap.
      style={keyboard ? undefined : { paddingBottom: "calc(0.375rem + env(safe-area-inset-bottom))" }}
    >
      {canPaste && (
        <Button
          size="default"
          className="min-w-16 shrink-0"
          onMouseDown={hold}
          onClick={onPaste}
        >
          Paste
        </Button>
      )}
      <Word label="esc" onMouseDown={hold} onClick={() => onKey("esc")} />
      <Word label="tab" onMouseDown={hold} onClick={() => onKey("tab")} />
      <Word
        label="ctrl"
        pressed={ctrl}
        onMouseDown={hold}
        onClick={() => onKey("ctrl")}
      />
      {ARROWS.map(({ key, label, icon: Icon }) => (
        <Button
          key={key}
          variant="secondary"
          size="icon"
          aria-label={label}
          className="shrink-0 border-border"
          onMouseDown={hold}
          onClick={() => onKey(key)}
        >
          <Icon />
        </Button>
      ))}
    </div>
  );
}

/**
 * A key that says what it sends. Mono, because that is what it is: a key on a
 * terminal, not a word in a sentence.
 */
function Word({
  label,
  pressed,
  onMouseDown,
  onClick,
}: {
  label: string;
  pressed?: boolean;
  onMouseDown: (event: React.MouseEvent) => void;
  onClick: () => void;
}) {
  return (
    <Button
      variant="secondary"
      size="default"
      // Only the sticky one carries a pressed state, and it carries it both
      // ways: `aria-pressed` for a screen reader and a fill for everyone
      // else. A modifier you cannot see the state of is worse than none.
      aria-pressed={pressed === undefined ? undefined : pressed}
      className={`min-w-12 shrink-0 border-border font-mono text-xs ${
        pressed ? "border-primary bg-primary-soft text-primary" : ""
      }`}
      onMouseDown={onMouseDown}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

/**
 * Keep the focus where it is. A button that takes focus on a phone closes the
 * software keyboard, so pressing esc would cost you the keyboard you pressed
 * it beside. The click still fires; only the focus move is cancelled.
 */
function hold(event: React.MouseEvent) {
  event.preventDefault();
}
