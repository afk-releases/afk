import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * The shells behind the terminal: the bookkeeping around a pty that
 * `shell-agent/` does inside a hub's shell pod (AFK-1124, ADR 0083): the
 * scrollback, the placement of a command card's text and the flags the card
 * reads.
 *
 * It imports nothing but Node's own modules, with explicit extensions, so the
 * shell pod's Node runs it as it stands (the runner's idiom). What the host
 * supplies is handed in: how a pty is spawned and what escaped it reaped,
 * and who is told when the list changes.
 */

/**
 * How much of each shell's output is kept for replay.
 *
 * The buffer is re-sent whole every time a browser attaches, and the attach
 * that matters is a phone rejoining over the tailnet — so this is sized to
 * cover a noisy `pnpm install` without making every reconnect slow. Ten
 * shells cost 2.5MB, which is nothing beside what a single Next route
 * compiles into.
 */
export const SCROLLBACK_BYTES = 256 * 1024;

/**
 * A ceiling on live shells, so a client in a retry loop cannot spawn without
 * limit. Nothing reaps a shell on a timer on a Mac — see `openShell` — so
 * this is the only bound there is, and 16 is far past what a person opens by
 * hand. A hub's shell pod ends whole after an hour idle (`shell-agent/`).
 */
export const MAX_SHELLS = 16;

/**
 * `TERM` for the child, set over whatever the environment probe produced.
 *
 * `shellEnv()` runs its probe with `TERM=dumb` (it wants an environment, not
 * a line editor) and returns what the shell printed — so the value that
 * arrives here is `dumb`, and a shell that believes it is on a dumb terminal
 * draws no prompt, no colour and no completion. xterm.js is a 256-colour
 * xterm; this is afk telling the truth about what is on the other end.
 */
export const TERM = "xterm-256color";

/** zsh's line editor announces itself by turning bracketed paste on. */
const BRACKETED_PASTE_ON = "[?2004h";
/** And turns it off as it hands the line over: a command has begun. */
const BRACKETED_PASTE_OFF = "\u001b[?2004l";
const PASTE_START = "[200~";
const PASTE_END = "[201~";

/** One step left for the shell's line editor — how a placed cursor walks back. */
const CURSOR_LEFT = "\u001b[D";

/**
 * How long to wait for the line editor before placing the text anyway.
 *
 * Ten seconds, and it is a backstop rather than a schedule: a shell that says
 * `ESC[?2004h` — every zsh, and bash since 5.1 — is placed into the
 * millisecond it does, once a browser has sized the pty. This is for the one
 * that never says it, and for a pty no browser sizes, and nothing is waiting
 * on the timer but a card the human has not read yet.
 *
 * It replaced a three-second cap and a 250ms silence fallback, both of which
 * placed into a tty with no line editor on it. What that looks like, measured
 * at AFK-276 over repeated runs: the command with no prompt in front of it,
 * `^[[D` printed as four literal characters, and — the one that cost an hour
 * — the text landing in the line buffer with the cursor left at column 0, so
 * the secret you then typed went on the FRONT of the command. See
 * `placeWhenSettled` for why silence cannot be made to work.
 */
const SETTLE_CAP_MS = 10_000;

/** What the browser is told about a shell. No scrollback, no pid, no paths it cannot use. */
export interface ShellSummary {
  id: string;
  /** The tab's word — a repo name, or the product's workspace. */
  label: string;
  /** A second line under the label: the todo a command card named, or null. */
  note: string | null;
  cwd: string;
  createdAt: string;
  /** Null while it runs; set once, and the tab keeps its scrollback after. */
  exited: { code: number; signal: number; at: string } | null;
  /** How many browsers are watching right now. */
  viewers: number;
  /**
   * The parked `request_command` call this shell was opened for (AFK-276), or
   * `stored:<id>` for a stored command card with no call behind it (AFK-890),
   * or null for a shell somebody opened by hand. It is how a command card that
   * was pressed on the phone, or before a reload, finds the shell it already
   * has instead of opening a second one.
   */
  requestId: string | null;
  /**
   * A placed command nobody has touched yet — what the banner above the
   * terminal is drawn from. `by` is the todo the session is on, where it has
   * one. It goes null when a carriage return reaches this shell, which is
   * when "nothing has run" stops being true — see `writeToShell` for why that
   * is not the first byte of any kind.
   */
  placed: { by: string | null } | null;
  /**
   * A placement that has been asked for and has **not** reached the prompt
   * yet — true from the spawn until the moment `land()` writes, and false for
   * a shell nobody placed into.
   *
   * It is what withholds Done on the command card (AFK-288). The card's only
   * report to the session is whether the command ran, so it must not offer
   * Done over a prompt the text has not arrived at — about 1.3s on an idle
   * machine and up to fourteen on a loaded one.
   *
   * Deliberately a second field rather than a flag on `placed`: the two have
   * different lifetimes. `placed` ends at the carriage return, and this ends
   * at the write, which is earlier and never comes back.
   */
  placing: boolean;
  /**
   * The card's place this shell opened at, as the server named it — a
   * product and a repo — or null for one opened anywhere else (AFK-6420).
   * It is how a command card finds the terminal already open at its place.
   */
  at: string | null;
  /**
   * The prompt is empty and the shell's own: a command card may place into
   * it now (AFK-6420). See `freeNow` for the three things that make it so.
   */
  free: boolean;
  /** Every card placed into this shell since it opened, by request id, so a reloaded card finds it. */
  placedFor: string[];
}

export type Sink = (chunk: Buffer) => void;

export interface LiveShell {
  id: string;
  label: string;
  note: string | null;
  cwd: string;
  createdAt: string;
  pty: PtyLike;
  /** What escaped the pty, for the reap when this shell is closed. */
  tracked: unknown;
  /** Newest last. See `remember` for how it is trimmed. */
  chunks: Buffer[];
  bytes: number;
  /** One per attached websocket; two browsers on one shell both get everything. */
  sinks: Set<Sink>;
  exited: { code: number; signal: number; at: string } | null;
  requestId: string | null;
  placed: { by: string | null } | null;
  /**
   * Cleared beside the write in `land()`, and **never** off `settling`:
   * `clearSettling` also runs when the shell exits and when it is closed,
   * neither of which has written anything. A shell that dies before its line
   * editor ever spoke is still placing, for ever, which is exactly right —
   * the command never reached a prompt, so Done is never offered for it.
   */
  placing: boolean;
  at: string | null;
  /** `ESC[?2004h` came after the last `ESC[?2004l`: a line editor is reading a line. */
  prompted: boolean;
  /** A byte was typed or placed since that prompt: the line is no longer empty. */
  touched: boolean;
  /** What the list last said of `free`, so it is pushed only when that changes. */
  free: boolean;
  placedFor: string[];
  /** Live only between spawn and the placement landing — see `placeWhenSettled`. */
  settling: {
    cap: NodeJS.Timeout;
    text: string;
    cursor: number;
    sawPaste: boolean;
    /** A browser has sent this pty its size since the spawn (AFK-6417). */
    sized: boolean;
    land: () => void;
  } | null;
}

/** What this needs of a pty: node-pty's `IPty`, as far as it is used here. */
export interface PtyLike {
  pid?: number;
  onData(cb: (data: Buffer | string) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

/** What differs between a Mac and a shell pod. */
export interface ShellHostDeps {
  /** Start the pty for a shell; `tracked` is handed back to `release` when it ends. */
  spawn(req: OpenShellRequest): Promise<{ pty: PtyLike; tracked?: unknown }>;
  /** What the list would say has changed: a shell opening, exiting or closing, a placement landing, the banner going. */
  changed(): void;
  /** A byte went into or came out of a shell: the shell pod's idle clock. */
  activity?(): void;
  /** Reap what escaped a shell's pty, once it has exited or been closed. */
  release?(tracked: unknown): Promise<unknown> | void;
  /**
   * Whether the shell at `pid` owns its terminal's foreground process group,
   * so no program it started is reading the pty. `/proc` by default.
   */
  foreground?(pid: number): boolean;
}

/** What `place` answers: placed (now, or already by this card), or why not. */
export type PlaceOutcome =
  | { placed: true; shell: ShellSummary }
  | { placed: false; why: "gone" | "busy" };

/** A command card's placement into a shell that is already open (AFK-6420). */
export interface PlaceRequest {
  text: string;
  cursor?: number | null;
  requestId: string;
  placedBy?: string | null;
  /** The tab's second line from now on: the card's ref. */
  note?: string | null;
  /** A press of Place it again: placed only while free, never answered as already placed. */
  again?: boolean;
}

/** How many cards a shell remembers placing, newest kept. */
const PLACED_FOR_KEPT = 32;

export interface ShellHost {
  open(req: OpenShellRequest): Promise<ShellSummary>;
  list(): ShellSummary[];
  get(id: string): ShellSummary | null;
  attach(id: string, sink: Sink): { replay: Buffer; detach: () => void } | null;
  write(id: string, data: Buffer): void;
  resize(id: string, cols: number, rows: number): void;
  close(id: string): Promise<boolean>;
  /**
   * Place a command card's text at the prompt of a shell already open, only
   * while it is free, at this moment; refused otherwise (AFK-6420). A shell
   * that is busy and already holds this card's request id answers placed, so
   * two browsers waiting on one card place it once.
   */
  place(id: string, req: PlaceRequest): PlaceOutcome;
  /** Close every shell, as a shell pod does before it ends. */
  closeAll(): Promise<void>;
}

/** Where a shell opens, as the caller asks for it. */
export interface OpenShellRequest {
  cwd: string;
  label: string;
  note?: string | null;
  /**
   * Text to put at the prompt without running it — a command card's doing
   * (AFK-276). Never contains a newline; the route refuses one, because "this
   * places, it does not run" is the whole promise.
   */
  place?: string | null;
  /**
   * Where the cursor is left afterwards, counted back from the end of the
   * placed text — so a command ending `--value ''` can hand you the gap
   * between the quotes rather than the end of the line.
   */
  cursor?: number | null;
  /** The parked call this shell belongs to, and the todo that asked. */
  requestId?: string | null;
  placedBy?: string | null;
  /** The card's place this opens at, for `ShellSummary.at`. */
  at?: string | null;
}

/**
 * Keep the tail of what a shell has said, dropping from the front once it is
 * over the cap — and dropping to a **newline**, not to an arbitrary byte.
 *
 * A replay that began mid-escape-sequence would hand xterm.js half a control
 * code and leave the screen in whatever mode that half implied; one that
 * began mid-character would draw a replacement glyph. Neither is worth the
 * few hundred bytes that resuming at a line boundary costs.
 */
export function remember(shell: { chunks: Buffer[]; bytes: number }, chunk: Buffer): void {
  shell.chunks.push(chunk);
  shell.bytes += chunk.length;
  if (shell.bytes <= SCROLLBACK_BYTES) return;
  while (shell.bytes > SCROLLBACK_BYTES && shell.chunks.length > 1) {
    shell.bytes -= shell.chunks.shift()!.length;
  }
  const head = shell.chunks[0];
  const nl = head.indexOf(0x0a);
  // No newline in the oldest chunk at all means a single enormous line; there
  // is no boundary to resume at, so it is left as it is rather than cut.
  if (nl >= 0 && nl + 1 < head.length) {
    shell.bytes -= nl + 1;
    shell.chunks[0] = head.subarray(nl + 1);
  }
}

/**
 * A set of shells over `shells`, which the caller owns.
 */
export function createShellHost(deps: ShellHostDeps, shells: Map<string, LiveShell> = new Map()): ShellHost {
  const nudge = () => deps.changed();
  const touch = () => deps.activity?.();
  const foreground = deps.foreground ?? ownsForeground;
  /** Read the free test again, and push the list where its answer changed. */
  const recheck = (live: LiveShell) => {
    const free = freeNow(live, foreground);
    if (free === live.free) return;
    live.free = free;
    nudge();
  };
  return {
    async open(req) {
      if (shells.size >= MAX_SHELLS) {
        throw new Error(
          `${MAX_SHELLS} terminals are already open — close one before opening another`,
        );
      }
      if (req.place?.includes("\n")) {
        throw new Error("text placed at a prompt cannot contain a newline");
      }
      const { pty: child, tracked } = await deps.spawn(req);
      const live: LiveShell = {
        id: randomUUID(),
        label: req.label,
        note: req.note ?? null,
        cwd: req.cwd,
        createdAt: new Date().toISOString(),
        pty: child,
        tracked: tracked ?? null,
        chunks: [],
        bytes: 0,
        sinks: new Set(),
        exited: null,
        requestId: req.requestId ?? null,
        placed: req.place ? { by: req.placedBy ?? null } : null,
        placing: Boolean(req.place),
        at: req.at ?? null,
        prompted: false,
        touched: false,
        free: false,
        placedFor: req.place && req.requestId ? [req.requestId] : [],
        settling: null,
      };
      shells.set(live.id, live);
      child.onData((data) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as string, "utf8");
        touch();
        remember(live, chunk);
        notePrompt(live, chunk);
        if (live.settling) noteSettling(live, chunk);
        recheck(live);
        for (const sink of live.sinks) sink(chunk);
      });
      child.onExit(({ exitCode, signal }) => {
        live.exited = { code: exitCode, signal: signal ?? 0, at: new Date().toISOString() };
        clearSettling(live);
        live.free = false;
        nudge();
        // The tab stays, with its scrollback, until you close it — the drawer's
        // "this shell exited" state. Only the record of what it spawned goes.
        void deps.release?.(live.tracked);
        live.tracked = null;
        for (const sink of live.sinks) sink(Buffer.alloc(0));
      });
      if (req.place) placeWhenSettled(live, req.place, req.cursor ?? 0, nudge);
      nudge();
      return summarise(live);
    },

    list() {
      return [...shells.values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(summarise);
    },

    get(id) {
      const live = shells.get(id);
      return live ? summarise(live) : null;
    },

    /**
     * Attach a browser. Returns the scrollback to replay and a handle for the
     * rest; several browsers may hold one at once, and each gets everything.
     *
     * Nothing is evicted when a second one arrives. That is the point of shells
     * living on the server — the laptop and the phone are two windows on one
     * shell — and it also means a reconnect that overlaps its own not-yet-noticed
     * dead socket is harmless rather than self-defeating.
     */
    attach(id, sink) {
      const live = shells.get(id);
      if (!live) return null;
      live.sinks.add(sink);
      return {
        replay: Buffer.concat(live.chunks),
        detach: () => {
          live.sinks.delete(sink);
        },
      };
    },

    write(id, data) {
      const live = shells.get(id);
      if (!live || live.exited) return;
      touch();
      // Anything typed means the line is no longer empty, whatever it was:
      // a line typed and then erased still counts, until a fresh prompt.
      live.touched = true;
      if (live.free) {
        live.free = false;
        nudge();
      }
      // The banner above a placed command says "Nothing has run: edit it, then
      // press Enter", and it goes when that stops being true — which is Enter,
      // and not the first byte of any kind. The first thing typed into a placed
      // command is very often the secret it was placed to receive, and a banner
      // that vanished at that keystroke would read as "it ran" over a line that
      // has not (AFK-275 caught this).
      if (live.placed && data.includes(0x0d)) {
        live.placed = null;
        // Inside the branch, so this is not on the keystroke path: it fires at
        // most once per placement, and it is what takes the banner down in the
        // browser that is not the one you typed into.
        nudge();
      }
      // node-pty's typings say `string`; with `encoding: null` it is bytes, and
      // handing it a Buffer is what keeps a multi-byte keystroke intact.
      live.pty.write(data as unknown as string);
    },

    /**
     * A pty has one size, so the last browser to say something wins. A drawer
     * that is hidden sends no resize at all, which is what stops a background tab
     * squeezing the shell somebody else is looking at.
     *
     * The first size a browser sends is also what a first placement waits
     * for, beside the prompt (`placeWhenSettled`): it lands here where the
     * prompt came first.
     */
    resize(id, cols, rows) {
      const live = shells.get(id);
      if (!live || live.exited) return;
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return;
      try {
        live.pty.resize(Math.min(1000, Math.floor(cols)), Math.min(1000, Math.floor(rows)));
      } catch {
        // The pty went away between the check and the call.
        return;
      }
      noteSized(live);
    },

    place(id, req) {
      const live = shells.get(id);
      if (!live || live.exited) return { placed: false, why: "gone" };
      if (req.text.includes("\n") || req.text.includes("\r")) {
        throw new Error("text placed at a prompt cannot contain a newline");
      }
      // Read again now, the foreground with it, never what the list last
      // said: a program started since must not take the command.
      // A card it already holds is placed, busy or free: another browser
      // got there first, and only Place it again puts it in twice.
      if (!req.again && live.placedFor.includes(req.requestId)) return { placed: true, shell: summarise(live) };
      if (!freeNow(live, foreground)) {
        if (live.free) {
          live.free = false;
          nudge();
        }
        return { placed: false, why: "busy" };
      }
      touch();
      live.pty.write(placement(req.text, req.cursor ?? 0, true));
      live.touched = true;
      live.free = false;
      live.placed = { by: req.placedBy ?? null };
      if (req.note !== undefined) live.note = req.note;
      live.placedFor = [...live.placedFor.filter((r) => r !== req.requestId), req.requestId].slice(-PLACED_FOR_KEPT);
      nudge();
      return { placed: true, shell: summarise(live) };
    },

    /** Close a shell and forget it: its tab is gone, and so is its scrollback. */
    async close(id) {
      const live = shells.get(id);
      if (!live) return false;
      shells.delete(id);
      clearSettling(live);
      for (const sink of live.sinks) sink(Buffer.alloc(0));
      live.sinks.clear();
      try {
        live.pty.kill();
      } catch {
        // Already gone.
      }
      // The pty's own children die with it; this is for what left its group —
      // `az login`'s browser, a server somebody started by hand.
      await deps.release?.(live.tracked);
      live.tracked = null;
      nudge();
      return true;
    },

    async closeAll() {
      for (const id of [...shells.keys()]) await this.close(id);
    },
  };
}

/**
 * Put text at the prompt once the shell is ready for it, and never a newline.
 *
 * "Ready" is not a fixed delay — a cold zsh loading nvm takes seconds, and
 * every other start takes none — and it is not the prompt string either,
 * which is a fact about a `.zshrc` afk does not own and cannot read. What it
 * watches instead is the pty's own behaviour: zsh emits `ESC[?2004h` each
 * time its line editor starts reading a line, which is precisely the moment
 * the text should land. That signal, and nothing else but the cap behind it.
 *
 * **There is no silence fallback, and that is a correction.** Waiting for the
 * pty to go quiet for a quarter-second reads as "the prompt has settled" and
 * is in fact "the shell is between two things it is doing": measured at
 * AFK-276 over a login shell, the last startup chunk and `ESC[?2004h` were
 * 113ms apart on an idle machine, so any gap the fallback could survive is a
 * gap a loaded one can exceed. Two runs in three placed early, and early is
 * not a near miss — text written before the line editor is reading lands in
 * the buffer with the cursor at column 0, so the secret typed next goes on
 * the FRONT of the command. No proxy for "the line editor is reading" can be
 * right; the line editor saying so is not a proxy.
 *
 * Where bracketed paste *was* seen the text is sent inside it, so the shell
 * treats it as pasted rather than typed: a control character that survived
 * validation still could not run anything.
 *
 * The cursor then walks back from the end, one `ESC[D` per character, so a
 * command ending `--value ''` hands you the gap between the quotes (AFK-276).
 * Left-arrows go *after* the paste-end marker, never inside it: inside, the
 * shell takes them as three more characters of pasted text and you get
 * `^[[D^[[D` sitting in your command line. Nothing here can run anything —
 * a cursor move is a cursor move — but it is worth knowing that the walk is
 * by character and a multi-byte one still counts once, which is what the
 * spread below is for.
 *
 * **It also waits for a browser's size** (AFK-6417, ADR 0083). A shell pod
 * spawns every pty at 80 by 24, and on a hub a card's open runs before the
 * drawer has attached, so the prompt can announce itself at a width no
 * browser draws. Text placed then and drawn at another width lands in the
 * wrong place once bash redraws it, and a resize after the placement redraws
 * the prompt a row up over what is above it. So the text lands at whichever
 * of the prompt and the first resize comes second, and at the cap where no
 * browser sends one: a hidden drawer sends none.
 */
function placeWhenSettled(live: LiveShell, text: string, cursor: number, nudge: () => void): void {
  const land = () => {
    const settling = live.settling;
    if (!settling) return;
    clearSettling(live);
    if (live.exited) return;
    live.pty.write(placement(settling.text, settling.cursor, settling.sawPaste));
    live.touched = true;
    // The two lines that make AFK-288's card safe, and their order is the
    // point: the flag drops only once the bytes have gone, and the browser is
    // told in the same breath, because nothing else is going to tell it.
    live.placing = false;
    nudge();
  };
  live.settling = { text, cursor, sawPaste: false, sized: false, land, cap: setTimeout(land, SETTLE_CAP_MS) };
}

/**
 * Exactly what goes down the pty when a placement lands — the one part of this
 * that can be looked at without a shell, and the part worth looking at.
 */
export function placement(text: string, cursor: number, sawPaste: boolean): string {
  // The cursor walk rides on the SAME signal as the paste, and that is the
  // point of tying them together: `ESC[?2004h` is the line editor saying it
  // is reading, and a left-arrow only means "move left" to something that is.
  // Sent to a tty with no line editor on it, the three bytes are echoed as
  // the four characters `^[[D` — measured, on a shell that had not printed
  // its prompt yet. Where the editor never announced itself the text still
  // goes in; the cursor simply stays at the end, which is where it would have
  // been anyway before this existed.
  if (!sawPaste) return text;
  // By character rather than by code unit: an emoji in a command is one step
  // left for the line editor, and two for `String.length`.
  const back = Math.min(cursor, [...text].length);
  return back > 0 ? `${PASTE_START}${text}${PASTE_END}${CURSOR_LEFT.repeat(back)}` : `${PASTE_START}${text}${PASTE_END}`;
}

/**
 * The line editor announcing itself, which with a browser's size is the only
 * thing that lands a placement before the cap: that sequence *is* zle saying
 * it is reading.
 *
 * A sequence split across two chunks is missed, and the cap catches it ten
 * seconds later — a rare slow placement, where the alternative is a fast
 * wrong one.
 */
function noteSettling(live: LiveShell, chunk: Buffer): void {
  const settling = live.settling;
  if (!settling) return;
  if (!chunk.includes(BRACKETED_PASTE_ON)) return;
  settling.sawPaste = true;
  if (settling.sized) settling.land();
}

/** A browser has sized the pty: the placement lands now where the prompt is already up. */
function noteSized(live: LiveShell): void {
  const settling = live.settling;
  if (!settling) return;
  settling.sized = true;
  if (settling.sawPaste) settling.land();
}

/**
 * Follow the line editor through the output: `ESC[?2004h` is a prompt being
 * read, `ESC[?2004l` the line handed over as a command, and whichever comes
 * last in the chunk is where it stands. A fresh prompt has had nothing typed
 * into it yet. Like `noteSettling`, a sequence split across two chunks is
 * missed, and the next prompt catches up.
 */
function notePrompt(live: LiveShell, chunk: Buffer): void {
  const on = chunk.lastIndexOf(BRACKETED_PASTE_ON);
  const off = chunk.lastIndexOf(BRACKETED_PASTE_OFF);
  if (on < 0 && off < 0) return;
  if (on > off) {
    live.prompted = true;
    live.touched = false;
  } else {
    live.prompted = false;
  }
}

/**
 * A terminal is free (AFK-6420) when three things hold at once: the shell
 * afk spawned is in front, owning the pty's foreground process group; it has
 * announced a prompt since its last command began; and nothing has been
 * typed or placed since that prompt. The first is what keeps a program
 * started from it busy — a REPL, `ssh`, `kubectl exec -it`, a nested shell
 * or `read -e` all announce bracketed paste themselves, and that alone would
 * read as the shell's prompt. A shell still settling its first placement is
 * never free.
 */
export function freeNow(live: LiveShell, foreground: (pid: number) => boolean = ownsForeground): boolean {
  if (live.exited || live.settling || !live.prompted || live.touched) return false;
  const pid = live.pty.pid;
  return typeof pid === "number" && pid > 0 && foreground(pid);
}

/**
 * Whether `pid` owns its terminal's foreground: `tpgid` in `/proc/<pid>/stat`
 * equals the pid. The fields after the command's closing parenthesis are
 * state, ppid, pgrp, session, tty_nr and then tpgid. Where `/proc` can't be
 * read (a Mac, a pipe with no process behind it) it says no, so nothing is
 * placed into a terminal whose foreground nobody can see.
 */
export function ownsForeground(pid: number): boolean {
  try {
    return tpgidOf(readFileSync(`/proc/${pid}/stat`, "utf8")) === pid;
  } catch {
    return false;
  }
}

/** The `tpgid` in a `/proc/<pid>/stat` line, or null where it isn't one. */
export function tpgidOf(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const tpgid = Number(stat.slice(close + 1).trim().split(/\s+/)[5]);
  return Number.isInteger(tpgid) ? tpgid : null;
}

function clearSettling(live: LiveShell): void {
  if (!live.settling) return;
  clearTimeout(live.settling.cap);
  live.settling = null;
}

function summarise(live: LiveShell): ShellSummary {
  return {
    id: live.id,
    label: live.label,
    note: live.note,
    cwd: live.cwd,
    createdAt: live.createdAt,
    exited: live.exited,
    viewers: live.sinks.size,
    requestId: live.requestId,
    placed: live.placed,
    placing: live.placing,
    at: live.at,
    free: live.free,
    placedFor: live.placedFor,
  };
}

