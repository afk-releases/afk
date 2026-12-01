/**
 * What the phone's key bar puts on the wire (AFK-275).
 *
 * Kept apart from the bar that draws it and the sheet that owns it, because
 * this is the part with a right and a wrong answer: an escape sequence is
 * either the one zsh's line editor recognises or it is a stray character in
 * the middle of a command, and that is worth a test rather than an eye.
 */

export type BarKey = "esc" | "tab" | "ctrl" | "left" | "right" | "up" | "down";

/** ctrl is not armed. What each key sends on its own. */
const PLAIN: Record<BarKey, string> = {
  esc: "\x1b",
  tab: "\t",
  // ctrl sends nothing: it arms, and the key after it is what travels.
  ctrl: "",
  left: "\x1b[D",
  right: "\x1b[C",
  up: "\x1b[A",
  down: "\x1b[B",
};

/**
 * ctrl is armed. The arrows gain xterm's modifier parameter, which is what
 * gives you back-a-word at a prompt. esc and tab are unchanged: ctrl-[ *is*
 * escape and ctrl-I *is* tab, so the modifier has nowhere to go.
 */
const WITH_CTRL: Record<BarKey, string> = {
  ...PLAIN,
  left: "\x1b[1;5D",
  right: "\x1b[1;5C",
  up: "\x1b[1;5A",
  down: "\x1b[1;5B",
};

export function keySequence(key: BarKey, ctrl: boolean): string {
  return (ctrl ? WITH_CTRL : PLAIN)[key];
}

/**
 * One keystroke from the software keyboard, with ctrl armed. `c` becomes
 * 0x03 and the running command stops, which is the whole reason the key
 * exists.
 *
 * A single character only. A paste arrives through the same path as one chunk
 * of many, and turning a secret into control codes because ctrl was left
 * armed is nobody's intent — the sheet disarms before it pastes, and this is
 * the second lock on the same door.
 */
export function control(data: string): string {
  if (data.length !== 1) return data;
  const code = data.charCodeAt(0);
  // ctrl-space is NUL, and ctrl-? is delete. Neither falls out of the mask.
  if (code === 32) return "\x00";
  if (code === 63) return "\x7f";
  // @ through ~, which is every letter in either case: the mask is what a
  // terminal has always meant by "with control held".
  if (code >= 64 && code <= 127) return String.fromCharCode(code & 0x1f);
  return data;
}
