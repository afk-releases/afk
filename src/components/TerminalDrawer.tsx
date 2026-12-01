"use client";

import { useSight } from "./SightProvider";
import { adminAll } from "@/lib/sight";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronDown, Maximize2, Minimize2, Plus, TerminalSquare, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { failureLine, readReply, usePollCadence } from "@/lib/client-data";
import { behindBuild } from "@/lib/build-client";
import { useLive } from "@/lib/live-client";
import PlacedBanner from "./PlacedBanner";
import { ReadFailed } from "./Loading";
import { useScope } from "./ScopeProvider";
import { useSplitter } from "./Splitter";
import TerminalView, { type Connection } from "./TerminalView";
import RefText from "./RefText";
import type { OpenStep, Shell } from "./terminal-types";
import { splitNote } from "@/lib/terminal-note-words";
export type { OpenStep } from "./terminal-types";
export type { Shell } from "./terminal-types";

/**
 * The terminal drawer: a real shell in the person's shell pod on a hub,
 * along the bottom of every page, opened from the foot of the nav rail
 * (ADR 0031). Off a hub there are no shells (AFK-2282).
 *
 * The file holds two things. The drawer is the second of them, and it is `lg`
 * and up. The first is the state both shapes of the terminal share — which
 * shells exist, which one is on top, how the connection is going, and what is
 * standing in the way. Those are facts about the app rather than about the
 * chrome drawing them, so the phone's full-screen sheet (`TerminalSheet.tsx`,
 * AFK-275) reads them from the provider here instead of keeping a second copy
 * that polls the same list against the same server.
 *
 * The drawer is not mounted at all below `lg` — not merely hidden. A
 * `hidden lg:block` would still have mounted xterm.js and held a websocket
 * open on a phone, so the width is read in JavaScript and the whole thing
 * renders null; the sheet does the same in the other direction.
 *
 * The tabs are the *server's* shells, not this browser's: `GET /api/terminal`
 * is the list, so a shell opened at the desk is a tab on the phone too. What
 * is per-browser is only convenience — whether the drawer is open, how tall
 * it is, and which tab is on top — and that lives in `localStorage`.
 *
 * Opening it with nothing running starts a shell rather than showing an empty
 * state: you pressed the terminal button because you want a prompt. The one
 * exception is a hub with no image for terminals, off a session's page
 * (AFK-8592): there is nowhere to start one, so it says so in one line.
 */

/** Matches Tailwind's `lg`, which is where every layout in this app changes. */
const LG = 1024;

const OPEN_KEY = "afk:terminal-open";
const ACTIVE_KEY = "afk:terminal-active";
const HEIGHT_KEY = "afk:terminal-height";

/** An open a hub carries on with after answering, as GET /api/terminal lists it (AFK-4624). */
export interface CloudOpen {
  id: string;
  startedAt: string;
  step: OpenStep | null;
  failed: string | null;
  shellId: string | null;
}

/** How long a page waits for an open's shell before saying it didn't start: `ensurePod` gives up at three. */
export const OPEN_LIMIT_MS = 4 * 60 * 1000;

/**
 * When a page stops waiting for an open (AFK-8997): four minutes from the
 * press, or from the last time the list showed it waiting for room, since a
 * wait for room lasts until another person's terminal ends.
 */
export function openDeadline(at: number, roomAt: number | null | undefined): number {
  return Math.max(at, roomAt ?? 0) + OPEN_LIMIT_MS;
}

/** An open waiting for room in the shells' quota (AFK-8997), in the drawer and on a command card. */
export const WAITING_FOR_ROOM = "Waiting for room: every terminal the hub's node has room for is open. Yours starts when another person's ends.";

/** A failed open, in the words of AFK-4617's plan. */
export function didntStart(reason: string): string {
  return `Your terminal didn't start: ${reason.replace(/[.\s]+$/, "")}.`;
}

export const DIDNT_START_IN_TIME = "Your terminal didn't start within four minutes.";

/**
 * What the drawer and the sheet say off a session's page with no tab, on a
 * hub with no image for terminals (AFK-8592): the person has no terminal of
 * their own there, but a session's pod still opens one.
 */
export const NO_OWN_TERMINAL = "This hub has no terminal of yours. On a session's page, + opens a terminal in that session.";

/** The open with this id from this press, in a list GET gave. */
export function openOf(opens: CloudOpen[] | undefined, follow: { id: string; startedAt: string } | null | undefined): CloudOpen | null {
  if (!follow) return null;
  return opens?.find((o) => o.id === follow.id && o.startedAt === follow.startedAt) ?? null;
}

/**
 * A hub's word on the person's shell pod (AFK-1124), beside the list: null
 * until the list has said. `starting` while the pod is made or boots; `idleClosedAt` when it
 * last ended for an hour idle, taking its sign-ins with it.
 */
export interface ShellPod {
  state: "none" | "starting" | "ready";
  idleClosedAt: string | null;
}

/**
 * What anything outside the terminal may ask of it: whether it is showing,
 * and the one call that brings it up on a particular shell.
 *
 * `openShell` is the seam a command card comes through (AFK-276): the card
 * POSTs `/api/terminal` itself, takes the id off the answer and hands it
 * here. It never has to know whether this width gets a drawer or a sheet.
 */
export interface TerminalDrawerApi {
  open: boolean;
  setOpen: (open: boolean) => void;
  /**
   * There is a terminal to open at this width. False only until the width has
   * been read, which is the first paint.
   */
  available: boolean;
  openShell: (shellId: string) => void;
  /**
   * Open the terminal at once on a tab for an open the hub is carrying on
   * with (AFK-4624): a command card's press on a hub. The tab says the step,
   * and becomes the shell when it opens. Its id is `followId(open.id)`.
   */
  followOpen: (open: { id: string; startedAt: string }, tab: { label: string; note: string | null }) => void;
  /** The tab the drawer has on top, which a command card places into first where it is at the card's place (AFK-6420). */
  onTop: string | null;
}

/** The id of the tab that follows an open. */
export function followId(openId: string): string {
  return `opening:${openId}`;
}

/** Everything the two chromes share. Internal: `useTerminal()` below. */
interface TerminalApi extends TerminalDrawerApi {
  /** `lg` and up, which is the drawer; below it, the sheet. Null until read. */
  wide: boolean | null;
  /** The server's shells, with the ones it has lost kept alongside. */
  shells: Shell[] | null;
  /** The person's shell pod on a hub; null until the list has said, and on a hub with no terminal of theirs. */
  cloud: ShellPod | null;
  /** This is a hub, as the list says: null until it has (AFK-8592). */
  hub: boolean | null;
  /**
   * The person has a terminal of their own on this hub: false where it has
   * no image for terminals (AFK-8592), null until the list has said.
   */
  ownTerminal: boolean | null;
  /**
   * A shell can start where the page is: on a session's page, in its pod,
   * and anywhere else only where the person has a terminal of their own.
   */
  canStartHere: boolean;
  active: string | null;
  setActive: (id: string | null) => void;
  connection: Connection;
  setConnection: (state: Connection) => void;
  /** A standing fault, worth saying out loud while the retries carry on. */
  problem: string | null;
  setProblem: (problem: string | null) => void;
  /**
   * Why the last read of the list failed, afk's own refusal included, in
   * `failureLine`'s words, until a list reads again (AFK-5442, AFK-8509):
   * drawn as *Your terminals couldn't be read. …* (`ListFailed`).
   */
  listProblem: string | null;
  /** Start a shell where the page is. */
  startHere: () => void;
  refresh: () => Promise<void>;
  /** End a shell, or — where the server has already lost it — forget its tab. */
  closeShell: (shell: Shell) => Promise<void>;
  markGone: (shellId: string, afterDrop: boolean) => void;
}

const Ctx = createContext<TerminalApi>({
  open: false,
  setOpen: () => {},
  available: false,
  openShell: () => {},
  followOpen: () => {},
  onTop: null,
  wide: null,
  shells: null,
  cloud: null,
  hub: null,
  ownTerminal: null,
  canStartHere: true,
  active: null,
  setActive: () => {},
  connection: "connecting",
  setConnection: () => {},
  problem: null,
  setProblem: () => {},
  listProblem: null,
  startHere: () => {},
  refresh: async () => {},
  closeShell: async () => {},
  markGone: () => {},
});

/** What the nav rail's terminal button, and a command card, talk to. */
export function useTerminalDrawer(): TerminalDrawerApi {
  return useContext(Ctx);
}

/** What the drawer and the sheet talk to. */
export function useTerminal(): TerminalApi {
  return useContext(Ctx);
}

export function TerminalDrawerProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpenState] = useState(false);
  const [wide, setWide] = useState<boolean | null>(null);
  const [shells, setShells] = useState<Shell[] | null>(null);
  const [cloud, setCloud] = useState<ShellPod | null>(null);
  const [hub, setHub] = useState<boolean | null>(null);
  const [ownTerminal, setOwnTerminal] = useState<boolean | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [problem, setProblem] = useState<string | null>(null);
  const [listProblem, setListProblem] = useState<string | null>(null);
  const where = useWhere();
  const onSessionPage = useOnSessionPage();
  const canStartHere = onSessionPage || ownTerminal !== false;
  /** The tabs as last drawn, for `refresh` to read outside a state update. */
  const shellsRef = useRef<Shell[] | null>(null);
  shellsRef.current = shells;

  // Only the drawer's open state is remembered. A drawer that comes back
  // along the bottom edge is where you left it; a sheet that comes back is
  // the whole screen in front of the page you actually asked for, so the
  // phone opens closed every time and only a tap or a card opens it.
  const wideRef = useRef<boolean | null>(null);

  // Read after mount, never during render: `localStorage` and `matchMedia` do
  // not exist on the server, and seeding state from either would tear
  // hydration. Closed is the first paint for everybody.
  useEffect(() => {
    const query = window.matchMedia(`(min-width: ${LG}px)`);
    const track = () => {
      wideRef.current = query.matches;
      setWide(query.matches);
    };
    track();
    query.addEventListener("change", track);
    try {
      if (query.matches && localStorage.getItem(OPEN_KEY) === "true") setOpenState(true);
    } catch {
      // Private-mode Safari: it opens closed, which is the default anyway.
    }
    return () => query.removeEventListener("change", track);
  }, []);

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    if (!wideRef.current) return;
    try {
      localStorage.setItem(OPEN_KEY, String(next));
    } catch {
      // It still opens; it just forgets.
    }
  }, []);

  /**
   * A poll that could not be answered at all. It is the difference between
   * the two ways a shell disappears: afk went down and took every shell with
   * it, or afk is fine and somebody closed this one from another browser.
   */
  const outage = useRef(false);

  /**
   * The server's list, with the tabs it has lost kept alongside. A shell that
   * has ended is no longer the server's, but its screen is still what you
   * were reading, so the tab stays until you close it.
   */
  const refresh = useCallback(async () => {
    // A page behind the server's build reads nothing more (AFK-2875).
    if (behindBuild()) return;
    let body: { shells: Shell[]; cloud?: ShellPod; opens?: CloudOpen[]; hub?: boolean; ownTerminal?: boolean };
    try {
      const res = await fetch("/api/terminal");
      const reply = await readReply<typeof body>(res);
      if (!reply.ok) {
        // A refusal afk words, such as a shell pod that didn't answer in
        // time, or the door's 504, is said in the problem strip's place; the
        // tabs stay as they were.
        setListProblem(reply.line);
        outage.current = true;
        return;
      }
      body = reply.data;
    } catch (e) {
      setListProblem(await failureLine(e));
      outage.current = true;
      return;
    }
    const afterOutage = outage.current;
    outage.current = false;
    setListProblem(null);
    const cloudNow = body.cloud ?? null;
    setCloud(cloudNow);
    hubRef.current = body.hub === true;
    ownRef.current = body.ownTerminal !== false;
    setHub(body.hub === true);
    setOwnTerminal(body.ownTerminal !== false);
    // An open whose tab was closed before its shell came: the shell is ended
    // as it arrives, since nobody wants it (AFK-1603, AFK-4624).
    let serverShells = body.shells;
    for (const open of body.opens ?? []) {
      if (open.shellId && abandoned.current.delete(followId(open.id))) {
        void fetch(`/api/terminal/${open.shellId}`, { method: "DELETE" });
        serverShells = serverShells.filter((s) => s.id !== open.shellId);
      }
    }
    // The tab on top, where it follows an open whose shell is now listed, becomes that shell.
    const live = new Set(serverShells.map((s) => s.id));
    const swapped = new Map<string, string>();
    for (const s of shellsRef.current ?? []) {
      const open = s.opening && !s.opening.refused ? openOf(body.opens, s.opening.follow) : null;
      if (open?.shellId && live.has(open.shellId)) swapped.set(s.id, open.shellId);
    }
    setShells((prev) => {
      // A tab the server has lost is kept, with a word about why: its screen
      // is what you were reading, and losing it without explanation is the
      // thing this drawer must not do.
      // A tab still opening is not the server's yet, and has not ended: one
      // following an open takes its step, or its reason, from the list, and
      // gives way to its shell once that is listed.
      const kept = (prev ?? [])
        .filter((s) => !live.has(s.id))
        .flatMap((s) => {
          if (!s.opening) return [{ ...s, ended: endedHow(s, cloudNow, afterOutage) } as Shell];
          const open = s.opening.refused ? null : openOf(body.opens, s.opening.follow);
          if (!open) return [s];
          if (open.shellId && live.has(open.shellId)) return [];
          const refused = open.failed ? didntStart(open.failed) : null;
          const roomAt = open.step?.kind === "room" ? Date.now() : s.opening.roomAt;
          return [{ ...s, opening: { ...s.opening, step: open.step, refused, roomAt } }];
        });
      return [...serverShells, ...kept].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
    if (swapped.size) setActive((current) => (current && swapped.get(current)) || current);
  }, []);

  /**
   * Tabs still opening that were closed before their shell came: the shell
   * the server gives for one is ended as it arrives, since nobody wants it.
   */
  const abandoned = useRef(new Set<string>());
  /** What the last list said: a hub, and one where the person has a terminal of their own. */
  const hubRef = useRef(false);
  const ownRef = useRef(true);

  /**
   * A new shell gets its tab at once, named for where it is going (AFK-1603).
   * Starting can take a minute on a hub, and a refusal is about this shell
   * alone, so both are said in that tab and the tab that was open is left
   * alone. The server's shell takes the tab's place when it comes.
   */
  /** Point a tab still opening at its open, and give it four minutes, not counting a wait for room. */
  const follow = useCallback(
    (tabId: string, open: { id: string; startedAt: string }) => {
      const at = Date.now();
      setShells((prev) =>
        (prev ?? []).map((s) => (s.id === tabId && s.opening ? { ...s, opening: { ...s.opening, follow: open } } : s)),
      );
      const giveUp = () => {
        const left = openDeadline(at, shellsRef.current?.find((s) => s.id === tabId)?.opening?.roomAt) - Date.now();
        if (left > 0) {
          setTimeout(giveUp, left);
          return;
        }
        setShells((prev) =>
          (prev ?? []).map((s) =>
            s.id === tabId && s.opening && !s.opening.refused && s.opening.follow?.startedAt === open.startedAt
              ? { ...s, opening: { ...s.opening, refused: DIDNT_START_IN_TIME } }
              : s,
          ),
        );
      };
      setTimeout(giveUp, OPEN_LIMIT_MS);
      void refresh();
    },
    [refresh],
  );

  /**
   * On a hub the POST asks to be answered at once (AFK-4624), since making a
   * cold pod outlasts the door's cut: the tab then follows its open in the
   * list, and gives up after four minutes. A session's pod answers with the
   * shell.
   */
  const start = useCallback(async (target: Where) => {
    const openId = newOpenId();
    const placeholder = openingTab(target, hubRef.current, followId(openId));
    setShells((prev) => [...(prev ?? []), placeholder]);
    setActive(placeholder.id);
    const refuse = (refused: string) =>
      setShells((prev) =>
        (prev ?? []).map((s) => (s.id === placeholder.id && s.opening ? { ...s, opening: { ...s.opening, refused } } : s)),
      );
    let json: { shell?: Shell; open?: CloudOpen };
    try {
      const res = await fetch("/api/terminal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...target.body, background: true, openId }),
      });
      const reply = await readReply<{ shell?: Shell; open?: CloudOpen }>(res);
      if (!reply.ok) {
        refuse(reply.line);
        return;
      }
      json = reply.data;
    } catch (e) {
      refuse(await failureLine(e));
      return;
    }
    if (json.open) {
      follow(placeholder.id, json.open);
      return;
    }
    if (!json.shell) {
      refuse("the terminal would not start");
      return;
    }
    const shell = json.shell;
    if (abandoned.current.delete(placeholder.id)) {
      void fetch(`/api/terminal/${shell.id}`, { method: "DELETE" });
      return;
    }
    // A poll may have brought the shell in already, beside its placeholder.
    setShells((prev) =>
      (prev ?? []).filter((s) => s.id !== shell.id).map((s) => (s.id === placeholder.id ? shell : s)),
    );
    setActive((current) => (current === placeholder.id ? shell.id : current));
  }, [follow]);

  // Off a session's page on a hub with no terminal of the person's own, there is nowhere to start one (AFK-8592).
  const startHere = useCallback(() => {
    const target = where();
    if (!target.body.sessionId && !ownRef.current) return;
    void start(target);
  }, [start, where]);

  const closeShell = useCallback(
    async (shell: Shell) => {
      // A tab still opening has no shell to kill yet. Refused, there will be
      // none; starting, the one that comes is ended as it arrives.
      if (shell.opening) {
        if (!shell.opening.refused) abandoned.current.add(shell.id);
      } else if (!shell.ended) {
        // A shell the server has already lost has nothing to kill; closing
        // its tab is only forgetting what it said.
        await fetch(`/api/terminal/${shell.id}`, { method: "DELETE" });
      }
      setShells((prev) => (prev ?? []).filter((s) => s.id !== shell.id));
      setActive((current) => (current === shell.id ? null : current));
    },
    [],
  );

  const markGone = useCallback((shellId: string, afterDrop: boolean) => {
    setShells((prev) =>
      (prev ?? []).map((s) =>
        s.id === shellId ? { ...s, ended: afterDrop ? "restart" : "elsewhere" } : s,
      ),
    );
  }, []);

  const available = wide !== null;

  // Opening the terminal with nothing running starts a shell where the page
  // is: you pressed the button because you want a prompt, and an empty state
  // asking you to press a second one would be a step for its own sake.
  //
  // Only on the way *open*, though — a shell ending under you leaves its tab
  // and its banner standing rather than quietly replacing it with a fresh
  // prompt, which would read as if nothing had happened.
  const opening = useRef(false);
  useEffect(() => {
    if (!open) opening.current = true;
  }, [open]);

  /**
   * A shell somebody else opened for you, which is how a command card gets
   * you here. The id is known before the list is, so it is held until the
   * poll catches up: without that, the settling effect below would see an
   * `active` it does not recognise and move you to whichever tab is oldest,
   * which is not the shell you were sent to.
   */
  const wanted = useRef<string | null>(null);
  const openShell = useCallback(
    (shellId: string) => {
      wanted.current = shellId;
      // Not an empty open: a shell is already on its way, and starting a
      // second one beside it is the one thing that must not happen here.
      opening.current = false;
      setActive(shellId);
      setOpen(true);
      // Cleared whichever way the refresh goes. A shell that never arrives —
      // closed from another browser between the POST and this — must not
      // leave the tab settling wedged for ever.
      void refresh().then(() => {
        wanted.current = null;
      });
    },
    [refresh, setOpen],
  );

  const followOpen = useCallback(
    (open: { id: string; startedAt: string }, tab: { label: string; note: string | null }) => {
      const id = followId(open.id);
      // A press again replaces the tab of the press before it.
      setShells((prev) => [
        ...(prev ?? []).filter((s) => s.id !== id),
        { ...openingTab({ body: {}, product: null }, true, id), label: tab.label, note: tab.note },
      ]);
      follow(id, open);
      openShell(id);
    },
    [follow, openShell],
  );

  /**
   * The list, once the terminal is open — pushed now, polled as a fallback.
   *
   * It used to be a five-second `setInterval` of its own, the last one
   * AFK-274's pass missed, because the shells were held in memory and
   * nudged nobody. It nudges now (AFK-288), so this takes the cadence every
   * other read in the app takes: a minute with the channel up, and the old
   * five seconds with it down. A tab closed from another browser goes at once
   * rather than within five seconds.
   *
   * `useLive(null)` while the drawer is shut is the documented opt-out, so a
   * page with no terminal on screen joins no channel for one — there are no
   * tabs being looked at to be stale.
   */
  const live = useLive(open && available ? refresh : null);
  const cadence = usePollCadence(live);
  useEffect(() => {
    if (!open || !available) return;
    void refresh();
    const timer = setInterval(() => void refresh(), cadence);
    return () => clearInterval(timer);
  }, [open, available, refresh, cadence]);

  // Remember which tab was on top, so re-opening the terminal lands where you
  // left it rather than on whichever shell happens to be oldest.
  useEffect(() => {
    if (active === null) {
      try {
        setActive(localStorage.getItem(ACTIVE_KEY));
      } catch {
        // Nothing remembered; the first shell wins below.
      }
      return;
    }
    // A tab still opening is gone after a reload, so it is not remembered.
    if (active.startsWith(OPENING)) return;
    try {
      localStorage.setItem(ACTIVE_KEY, active);
    } catch {
      // It still works; it just forgets.
    }
  }, [active]);

  // Which tab is on top, settled once the list is in.
  useEffect(() => {
    if (!open || !available || shells === null) return;
    if (wanted.current) return;
    if (shells.length === 0) {
      if (!opening.current) return;
      opening.current = false;
      // The drawer says there is no terminal of the person's own here instead (AFK-8592).
      if (canStartHere) startHere();
      return;
    }
    opening.current = false;
    if (!active || !shells.some((s) => s.id === active)) setActive(shells[0].id);
  }, [open, available, shells, active, startHere, canStartHere]);

  const api = useMemo<TerminalApi>(
    () => ({
      open,
      setOpen,
      available,
      openShell,
      followOpen,
      onTop: active,
      wide,
      shells,
      cloud,
      hub,
      ownTerminal,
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
    }),
    [
      open,
      setOpen,
      available,
      openShell,
      followOpen,
      wide,
      shells,
      cloud,
      hub,
      ownTerminal,
      canStartHere,
      active,
      connection,
      problem,
      listProblem,
      startHere,
      refresh,
      closeShell,
      markGone,
    ],
  );
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

/** The terminal is an Admin at All clients' alone (AFK-1039): nobody else's page draws it. */
export default function TerminalDrawer() {
  return adminAll(useSight()) ? <TerminalDrawerBody /> : null;
}

function TerminalDrawerBody() {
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
  const [filled, setFilled] = useState(false);

  const splitter = useSplitter({
    axis: "y",
    side: "end",
    min: 120,
    max: 900,
    initial: 330,
    otherMin: 160,
    storageKey: HEIGHT_KEY,
    label: "Terminal height",
  });

  if (!wide) return null;

  if (!open) return null;

  const current = shells?.find((s) => s.id === active) ?? null;
  const none = noOwnTerminalHere(shells, canStartHere);

  return (
    <>
      {!filled && splitter.separator}
      <section
        ref={splitter.panelRef}
        aria-label="Terminal"
        style={{ height: filled ? undefined : splitter.size }}
        // Filled, it covers the page rather than squeezing it. Sizing it to
        // the column's remainder instead means two flex children negotiating
        // over a terminal whose content height is however far it has
        // scrolled, which lands on 1px or on 3000 depending on which of them
        // is allowed to shrink. `SidebarInset` is `relative`, so this is
        // positioned against the page area and stops at the status bar.
        className={`flex flex-col border-t border-border bg-background ${
          filled ? "absolute inset-0 z-20" : "shrink-0"
        }`}
      >
        <div className="flex h-9 shrink-0 items-stretch gap-0.5 border-b border-border pr-1 pl-2 text-xs">
          {/* The tabs scroll sideways; the state and the two window controls
              do not. Sixteen shells is a lot of tab and none of it is worth
              pushing "hide" off the edge. */}
          <div className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto">
            {(shells ?? []).map((shell) => (
              <Tab
                key={shell.id}
                shell={shell}
                active={shell.id === active}
                connection={connection}
                onSelect={() => setActive(shell.id)}
                onClose={() => void closeShell(shell)}
              />
            ))}
            {canStartHere && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="New terminal"
                className="shrink-0 self-center text-muted-foreground"
                onClick={startHere}
              >
                <Plus />
              </Button>
            )}
          </div>
          {!none && <ConnectionDot shell={current} connection={connection} />}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={filled ? "Restore the terminal's height" : "Fill the window"}
            className="shrink-0 self-center text-muted-foreground"
            onClick={() => setFilled((f) => !f)}
          >
            {filled ? <Minimize2 /> : <Maximize2 />}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Hide the terminal"
            className="shrink-0 self-center text-muted-foreground"
            onClick={() => setOpen(false)}
          >
            <ChevronDown />
          </Button>
        </div>

        {problem && <p className="shrink-0 bg-warning-soft px-3.5 py-2 text-xs text-warning">{problem}</p>}
        <ListFailed failure={listProblem} />
        {/* Under the tab row, over the connection banner, which is where the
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
              onConnection={setConnection}
              onProblem={setProblem}
              onExited={() => void refresh()}
              onGone={(afterDrop) => markGone(shell.id, afterDrop)}
            />
          ))}
        </div>
      </section>
    </>
  );
}

/**
 * Off a session's page on a hub with no terminal of the person's own, with
 * no tab (AFK-8592): the drawer and the sheet say so, and draw no +, no
 * connection word and, on a phone, no key bar.
 */
export function noOwnTerminalHere(shells: Shell[] | null, canStartHere: boolean): boolean {
  return !canStartHere && shells !== null && shells.length === 0;
}

/** That line, a fact rather than a fault: muted, as `Opening`'s line is. */
export function NoOwnTerminal() {
  return <p className="shrink-0 px-3.5 py-2 text-xs text-muted-foreground">{NO_OWN_TERMINAL}</p>;
}

/**
 * A failed read of the list (AFK-8509), in the problem strip's place: muted
 * and `role="status"`, since a poll is no press and a later read mends it,
 * before the first list and over drawn tabs alike, as the Command card's.
 */
export function ListFailed({ failure }: { failure: string | null }) {
  if (failure === null) return null;
  return <ReadFailed failure={failure} name="Your terminals" className="shrink-0 px-3.5 py-2 text-xs" />;
}

/**
 * Why the server no longer has a shell: on a hub, its pod ended for an hour
 * idle since the shell opened; otherwise afk went down, or another browser
 * closed it.
 */
function endedHow(shell: Shell, cloud: ShellPod | null, afterOutage: boolean): NonNullable<Shell["ended"]> {
  // Over whatever the socket guessed first: an idle pod drops the connection
  // before the list can say why, so the tab may already read as a lost one.
  if (cloud?.idleClosedAt && cloud.idleClosedAt > shell.createdAt) return "idle";
  return shell.ended ?? (afterOutage ? "restart" : "elsewhere");
}

/** The prefix of a tab still opening's id, which no server shell has. */
const OPENING = "opening:";
let openings = 0;

/** An id for an open this page asks for, unique enough among one person's. */
function newOpenId(): string {
  return `${Date.now().toString(36)}-${++openings}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * A tab for a shell asked for and not yet given, named as the server will
 * name it where the page can tell: a session's shell is named by its todo
 * on the server, so it reads "session" until then.
 */
export function openingTab(target: Where, hub: boolean, id = `${OPENING}${++openings}`): Shell {
  const session = Boolean(target.body.sessionId) && hub;
  return {
    id,
    label: session ? "session" : target.product ? "workspace" : "home",
    note: session ? null : target.product,
    cwd: "",
    createdAt: new Date().toISOString(),
    exited: null,
    viewers: 0,
    requestId: null,
    placed: null,
    placing: false,
    opening: { refused: null, session },
  };
}

/**
 * What a tab still opening says (AFK-1603): why it was refused, or that it
 * is on its way. On a hub, the line while the person's shell pod is being
 * made or boots (AFK-1124); a session's pod is already up, or refuses.
 */
export function Opening({ shell, cloud }: { shell: Shell; cloud: ShellPod | null }) {
  if (!shell.opening) return null;
  if (shell.opening.refused) {
    return (
      <p className="shrink-0 bg-warning-soft px-3.5 py-2 text-xs text-warning">{shell.opening.refused}</p>
    );
  }
  const step = shell.opening.session ? null : shell.opening.step;
  const cloudStarting = !shell.opening.session && (cloud?.state === "starting" || Boolean(shell.opening.follow));
  return (
    <p className="shrink-0 px-3.5 py-2 text-xs text-muted-foreground">
      {step?.kind === "room"
        ? WAITING_FOR_ROOM
        : step
        ? `Starting your terminal: ${stepWords(step)}.`
        : cloudStarting
          ? "Starting your terminal. The first one can take a minute."
          : "Opening a terminal."}
    </p>
  );
}

/**
 * Which repos an open left alone, and why (AFK-8835): whole, in `Opening`'s
 * place once the tab is open, since the tab's note is cut at 8rem and the
 * sheet's pill at 6rem. Muted, as the shell itself works. The hub writes it
 * into the note after a newline (`terminal-note-words.ts`).
 */
export function LeftAlone({ shell }: { shell: Shell }) {
  const { left } = splitNote(shell.note);
  if (shell.opening || !left) return null;
  return <p className="shrink-0 px-3.5 py-2 text-xs text-muted-foreground">{left}</p>;
}

/** A step of an open, as the tab's line goes on after "Starting your terminal:" (AFK-4617's plan). */
function stepWords(step: OpenStep): string {
  if (step.kind === "pod" || step.kind === "room") return "setting it up";
  if (step.kind === "repo") return `bringing ${step.repo} up to main`;
  return "opening it";
}

/**
 * The three ways a terminal stops being a live shell, said in its own words.
 *
 * Reconnecting is the only one of them that is not final, and the sentence
 * says so: the shell is still in its pod, and what it printed meanwhile is
 * waiting in the ring buffer.
 */
export function Banner({
  shell,
  hub,
  connection,
  problem,
  onNew,
}: {
  shell: Shell;
  /** On a hub, whose terminals are in pods: the words say how one ended. */
  hub: boolean;
  connection: Connection;
  /** A standing fault, already shown above. See the reconnecting case below. */
  problem: string | null;
  /** New terminal, where one can start where the page is; null draws none (AFK-8592). */
  onNew: (() => void) | null;
}) {
  // A tab still opening says its own piece (`Opening`); the connection is
  // some other tab's.
  if (shell.opening) return null;
  const over =
    shell.ended === "idle"
      ? "Your terminals closed after an hour idle, and their sign-ins went with them."
      : shell.ended === "restart"
      ? hub
        ? "afk lost the connection to this terminal."
        : "afk restarted, which ended every terminal."
      : shell.ended === "elsewhere"
        ? "Another browser closed this terminal."
        : shell.exited
          ? "This terminal exited. The scrollback stays until you close the tab."
          : null;
  if (over) {
    return (
      <div className="flex shrink-0 items-center gap-3 px-3.5 py-2 text-xs">
        <span className="flex-1 text-muted-foreground">{over}</span>
        {onNew && (
          <Button size="sm" className="shrink-0" onClick={onNew}>
            New terminal
          </Button>
        )}
      </div>
    );
  }
  // Only when the retrying is genuinely hopeful. With a standing fault above
  // — the websocket server never bound its port — "comes back when this
  // reconnects" is a promise nothing is going to keep.
  if (connection === "reconnecting" && !problem) {
    return (
      <p className="shrink-0 bg-warning-wash px-3.5 py-2 text-xs">
        This terminal is still running. What it printed meanwhile comes back when it reconnects.
      </p>
    );
  }
  return null;
}

/**
 * The dot and the word beside it, in one place: the drawer puts them in its
 * toolbar and the sheet under its title, and two copies of this would be two
 * vocabularies for the same four states.
 */
export function describeConnection(
  shell: Shell | null,
  connection: Connection,
): [tone: string, word: string] {
  if (shell?.opening) return ["bg-muted-foreground/60", shell.opening.refused ? "refused" : "starting"];
  if (shell?.exited || shell?.ended) return ["bg-muted-foreground/60", "ended"];
  if (connection === "connected") return ["bg-success", "connected"];
  if (connection === "reconnecting") return ["bg-warning", "reconnecting"];
  return ["bg-muted-foreground/60", "connecting"];
}

function ConnectionDot({ shell, connection }: { shell: Shell | null; connection: Connection }) {
  const [tone, word] = describeConnection(shell, connection);
  return (
    <span className="flex shrink-0 items-center gap-1.5 self-center pr-1 pl-2 text-muted-foreground">
      <span className={`size-[7px] rounded-full ${tone}`} aria-hidden />
      {word}
    </span>
  );
}

function Tab({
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
  // The tab on top is in sight: a new shell's tab opens at the end of a strip
  // that may already run off the edge, and what it says is said in it.
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);
  return (
    <span
      ref={ref}
      className={`group flex shrink-0 items-center gap-2 border-b-2 px-3 whitespace-nowrap ${
        active
          ? "border-primary bg-card text-foreground"
          : "border-transparent text-muted-foreground"
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        data-usage="Pick a shell"
        className="flex min-w-0 items-center gap-2 outline-none"
      >
        <span
          aria-hidden
          className={`size-[7px] shrink-0 rounded-full ${live ? "bg-primary" : "bg-muted-foreground/50"}`}
        />
        <span className="max-w-40 truncate font-mono">{shell.label}</span>
        {tab && (
          <span className="max-w-32 truncate text-muted-foreground"><RefText linked={false} text={tab} /></span>
        )}
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Close ${shell.label}`}
        data-usage="Close a shell"
        className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        onClick={onClose}
      >
        <X />
      </Button>
    </span>
  );
}

/**
 * Where a new shell opens, read off the page you are on: a product's
 * workspace container when there is one, and the home directory when there is
 * not. The repo within a product is AFK-276's to name — a command card knows
 * which repo its command belongs in; a page only knows the product.
 *
 * On a session's page it names the session (AFK-964): on a hub, a session in
 * a cell gets its shell in that session's pod. A session's page is
 * `/sessions/<id>`, or any surface with `?session=<id>` selected (an
 * exploration, a Do on its todo). The query is read when the shell is asked
 * for, not on render: this provider sits outside any Suspense boundary, and
 * selecting another session changes the query alone.
 */
interface Where {
  /** What the POST is sent. */
  body: { productId?: string; sessionId?: string };
  /** The product's name, for a tab opening in its workspace. */
  product: string | null;
}

function useWhere(): () => Where {
  const pathname = usePathname();
  // A product's own pages are at its scope's path (AFK-834), which names it
  // by slug; the scope has resolved that to its id.
  const { scope } = useScope();
  const onProduct = pathname?.startsWith("/p/") && scope.kind === "product";
  const productId = onProduct ? scope.id : "";
  const productName = onProduct ? scope.name : null;
  return useCallback(() => {
    const sessionId = sessionOfPage(pathname ?? "", typeof window === "undefined" ? "" : window.location.search);
    if (sessionId) return { body: { sessionId }, product: null };
    return productId ? { body: { productId }, product: productName } : { body: {}, product: null };
  }, [pathname, productId, productName]);
}

/**
 * Whether the page is a session's, for what the drawer draws: read as it
 * renders, where `useWhere` reads the query only once a shell is asked for.
 */
function useOnSessionPage(): boolean {
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? "";
  return sessionOfPage(pathname ?? "", search) !== null;
}

/** The session a page shows: `/sessions/<id>`, or the `?session=` it has selected. */
export function sessionOfPage(pathname: string, search: string): string | null {
  const own = /^\/sessions\/([^/]+)/.exec(pathname)?.[1];
  if (own) return decodeURIComponent(own);
  return new URLSearchParams(search).get("session") || null;
}

/** The rail's button, which is the way in at `lg` and above. */
export function TerminalRailButton({ className }: { className?: string }) {
  const { open, setOpen } = useTerminalDrawer();
  const { wide } = useTerminal();
  if (!wide) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      // Named by the word on it, with `aria-pressed` carrying the state. An
      // `aria-label` here would give this the same name as the drawer's own
      // hide button, and two controls that answer to "hide the terminal" are
      // two controls a screen reader cannot tell apart.
      aria-pressed={open}
      onClick={() => setOpen(!open)}
      className={`w-full justify-start gap-2 ${
        open ? "bg-primary-soft text-primary" : "text-muted-foreground"
      } ${className ?? ""}`}
    >
      <TerminalSquare />
      <span className="truncate">Terminal</span>
    </Button>
  );
}
