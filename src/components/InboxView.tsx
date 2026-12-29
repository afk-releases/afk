"use client";

import { AMENDMENT_ROLE } from "./AmendmentAnswer";
import { NoticePane } from "./NoticePane";
import { AmendmentBody } from "./InboxAmendmentPane";
import InboxAssign from "./InboxAssign";
import { AssignWork, useKeptOwner } from "./OwnerLine";
import { InboxReadOnly, readOnlyLine, useInboxReadOnly } from "./inbox-read-only";
export { AmendmentRead } from "./InboxAmendmentPane";
import { AheadLine, StoppedLine, StuckActions, StuckBody } from "./InboxStuckPane";
import { ByEyeBody, clockOf } from "./InboxByEyePane";
import { AlertBody, CredentialBody, LimitBody, ReadyBody, ResetBody } from "./InboxNoticeBodies";
import { TeamPane } from "./TeamPane";
import InboxWhyChip from "./InboxWhyChip";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import {
  ArrowRight,
  CircleHelp,
  TerminalSquare,
  CircleCheck,
  CirclePause,
  Gauge,
  KeyRound,
  ListChecks,
  MousePointerClick,
  Presentation,
  RotateCcw,
  Route,
  RouteOff,
  ImageOff,
  Image as ImageIcon,
  Lightbulb,
  ListOrdered,
  MonitorSmartphone,
  Scale,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  UsersRound,
  UserRoundPlus,
  type LucideIcon,
} from "lucide-react";
import { beingSetUp, newestFirstItems, ownerScopeOf, type ByEyeSetUpState, type LeanInboxPayload, openInboxItems, type LeanInboxItem, type InboxSettled } from "@/lib/domain/activity";
import { NEW_DECISION } from "@/lib/domain/amendments";
import { andList } from "@/lib/pace-words";
import { ROLE_OR_GROUP_LABEL, type InboxKind } from "@/lib/domain/delivery-chains";
import { type TodoNeed } from "@/lib/domain/todos";
import { DRAFTED_TODO_CARD, PARKED_AFTER } from "@/lib/transcript";
import { attemptSignal, failureLine, readReply, useAgainWhile, useDetail, useDropWhenGone, useUrlState } from "@/lib/client-data";
import { cardKind } from "@/lib/stored-card";
import { CLICK_OP_LABEL } from "@/lib/click-op";
import { placedCommand } from "@/lib/domain/cards";
import { fromLine, inboxItemHref, inboxTime, seenLine, settledLine, waitedFor } from "@/lib/inbox-format";
import { isRef } from "@/lib/refs";
import { useWrite } from "./useWrite";
import { plainClick } from "./EpicPill";
import { useInbox } from "./InboxProvider";
import { useAppStatus } from "./StatusProvider";

import { useTodoActions } from "./useTodoActions";
import Loading, { ReadFailed } from "./Loading";
import LoadMoreRow from "./LoadMoreRow";
import PageHeader from "./PageHeader";
import { InPlaceBack, useHrefWithout } from "./BackControl";
import { useSplitter } from "./Splitter";
import TabTitle from "./TabTitle";
import { useYou } from "./you-context";
import RefChip, { ChipIcon, INLINE_ICON } from "./RefChip";
import { Unblocks } from "./Unblocks";
import SessionPanel from "./SessionPanel";
import { InInboxPane } from "./PermissionBody";
import ApprovalLines from "./ApprovalLines";
import TodoDetail from "./TodoDetail";
import AskRowWhy from "./AskRowWhy";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clientAt, type PageScope } from "@/lib/scope";
import RefText from "./RefText";
import NewTeamPane from "./NewTeamPane";
import { ProposalPane } from "./ProposalPane";
import { JourneyPane } from "./JourneyPane";
import { StillPane } from "./StillPane";
import { LetThroughPane } from "./LetThroughPane";
import { PlaceNextPane } from "./PlaceNextPane";
import { useOnlyGuest } from "./SightProvider";
import { GuestAskPane, GuestQuestionPane } from "./GuestPanes";

/* ---------------------------------------------------------------------------
 * The Inbox (AFK-685, part I3 of AFK-683's plan): one screen for everything
 * that needs you, across every product. On 10 Oct what needed the user was
 * in eight places; this is the one.
 *
 * Since AFK-760 (M1 of AFK-759's plan, drawn on its canvas's "Inbox ·
 * desktop" and "Inbox · phone") it reads like mail: one list, newest first,
 * each row From · Subject · Time. From reads like a sender's name, the
 * subject is a question's own header with the question carrying on in grey,
 * and a chip says what it unblocks. A row is bold with a dot until it is
 * opened, and what was settled in the last day stays where it stood, struck
 * through, saying how. There is no product column: From names the product.
 *
 * A row opens its pane beside the list (full screen below `lg`, with a back
 * arrow to the list), where it is acted on in place. A question's or a stuck
 * item's pane is the asking session itself (AFK-763, M2), scrolled to the
 * end, its stored card at the foot: the card the session page draws, so
 * refs hover and the conversation above it is the context. An ask keeps
 * I2's own pane, an amendment its diff and a demo *Start demo*. `?item=`
 * names the open one, so a link from Activity or the ops manager's tab
 * lands on it; nothing is open until a row is pressed or a link names one,
 * so unread means unread.
 *
 * Since AFK-790 (M6) it has two tabs. *Needs you* lists only what needs you
 * now, and is the one counted; *History* keeps every stay an item made
 * there, saying how and by whom it settled, and opens its pane read-only.
 * Nothing moves under you: an item open in the pane stays listed in *Needs
 * you*, its pane live, until you open something else or leave the page.
 * ------------------------------------------------------------------------- */

const GLYPH: Record<InboxKind, { icon: LucideIcon; label: string; word: string; className: string }> = {
  ask: { icon: ListChecks, label: "Ask", word: "Ask", className: "text-kind-proof" },
  question: { icon: CircleHelp, label: "Question", word: "Question", className: "text-primary" },
  amendment: { icon: Scale, label: "Amendment", word: "Amendment", className: "text-pill-yellow" },
  stuck: { icon: CirclePause, label: "Stuck session", word: "Stuck", className: "text-destructive" },
  demo: { icon: Presentation, label: "Kick-off", word: "Kick-off", className: "text-success" },
  by_eye: { icon: MonitorSmartphone, label: "Device check", word: "Device check", className: "text-info" },
  alert: { icon: TriangleAlert, label: "Platform alert", word: "Alert", className: "text-destructive" },
  held: { icon: ShieldCheck, label: "Held setting", word: "Held", className: "text-pill-yellow" },
  guardrail: { icon: ShieldAlert, label: "Guardrail change", word: "Guardrail", className: "text-warning" },
  limit: { icon: Gauge, label: "Out of usage", word: "Usage", className: "text-warning" },
  reset: { icon: RotateCcw, label: "Use a reset", word: "Reset", className: "text-warning" },
  proposal: { icon: Lightbulb, label: "Proposal", word: "Proposal", className: "text-primary" },
  place_next: { icon: ListOrdered, label: "Plan", word: "Plan", className: "text-primary" },
  journey: { icon: Route, label: "Journey", word: "Journey", className: "text-warning" },
  still: { icon: ImageIcon, label: "Still", word: "Still", className: "text-warning" },
  let_through: { icon: RouteOff, label: "Let-through", word: "Let-through", className: "text-destructive" },
  // A team's item (AFK-14296): UsersRound in sky, the colour a request wears.
  team: { icon: UsersRound, label: "Team", word: "Team", className: "text-person-sky" },
  // A proposed team (AFK-14771): UserRoundPlus in the Team item's sky, so both read as teams.
  new_team: { icon: UserRoundPlus, label: "New team", word: "New team", className: "text-person-sky" },
};

/** An account's credential item, or a failing trade's (AFK-15210), an alert under the credential item's id with no `credential`. */
const isCredentialItem = (item: LeanInboxItem): boolean => !!item.credential || !!item.alert?.id.startsWith("credential:");

/**
 * An item's glyph, and one for a kind this release doesn't know: a later
 * release's, read by a tab that hasn't reloaded (2.5). An account's
 * credential item is an alert that wears a key (AFK-1983), a failing
 * trade's too (AFK-15210), and a signed
 * document's first draft is an amendment that says so (AFK-3641).
 */
function glyphOf(item: LeanInboxItem): { icon: LucideIcon; label: string; word: string; className: string } {
  if (isCredentialItem(item)) return { icon: KeyRound, label: "Model account", word: "Account", className: "text-destructive" };
  // A notice wears the amendment's Scale in --info (AFK-7227): a document change that asks nothing.
  if (item.notice) return { ...GLYPH.amendment, label: "Notice", word: "Notice", className: "text-info" };
  if (item.amendment?.creates) return { ...GLYPH.amendment, label: "First draft", word: "First draft" };
  // A rewrite replaces its document whole (AFK-6983).
  if (item.amendment?.rewrite) return { ...GLYPH.amendment, label: "Rewrite", word: "Rewrite" };
  // A still's let-through wears the still's broken frame (AFK-5870).
  if (item.letThrough?.kind === "still") return { ...GLYPH.let_through, icon: ImageOff };
  // An account held for a reason of its own, not its usage (AFK-7095).
  if (item.limit?.reason) return { ...GLYPH.limit, label: "Account held", word: "Held" };
  // A click op is an ask that wears MousePointerClick in the ask's teal (AFK-10219).
  if (item.ask?.clickOp) return { ...GLYPH.ask, icon: MousePointerClick, label: CLICK_OP_LABEL, word: CLICK_OP_LABEL };
  // A command is a question that wears the terminal (AFK-7220), as its pane's head says Command.
  if (item.question?.command) return { ...GLYPH.question, icon: TerminalSquare, label: "Command", word: "Command" };
  return (GLYPH as Partial<Record<string, (typeof GLYPH)[InboxKind]>>)[item.kind] ?? { icon: CircleHelp, label: "Item", word: "Item", className: "text-muted-foreground" };
}

/** An age as the pane's byline reads it: `3 hours`, never "ago". */
function age(iso: string): string {
  if (Date.now() - new Date(iso).getTime() < 60000) return "just now";
  return formatDistanceToNowStrict(new Date(iso));
}

const STUCK_WORD: Record<NonNullable<LeanInboxItem["stuck"]>["why"], string> = {
  parked: "parked",
  stalled: "stalled",
  asking: "asking you",
  permission: "a permission",
  talking: "talking with you",
  holding: "ended holding a loose end",
};

/**
 * The list is the sized side at desk width, as on Todos and Explorations, so a
 * wider window gives the item pane the room its drawings and recordings want
 * (AFK-4643).
 */
const SPLITTER = {
  axis: "x",
  side: "start",
  min: 300,
  max: 720,
  initial: 420,
  storageKey: "afk.inboxListWidth",
  // The pane's 480px, and the 1px the divider's hairline takes from the row.
  otherMin: 481,
  label: "Resize the Inbox list",
} as const;

/** True below `lg`, where the pane is a sheet over the list. */
function useCompact(): boolean {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1023.98px)");
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return compact;
}

/**
 * Tell the server which items this Inbox has on screen (AFK-686): listed on
 * a visible page, so none of them pushes. Each appearance of a key is told
 * once per page (AFK-2806): a new batch under the same key is told again,
 * and so is a key that left the list and is back, since a sight counts only
 * for the appearance and stay it was of.
 */
function useMarkSeen(items: { key: string; at: string }[] | null) {
  // Each key told, with the appearance (its `at`) it was told for.
  const told = useRef(new Map<string, string>());
  // Anyone's who reads it, as the route says.
  const seen = useWrite("POST", "/api/inbox/seen");
  const joined = items?.map((i) => `${i.key}\t${i.at}`).join("\n") ?? null;
  useEffect(() => {
    if (joined === null || !seen) return;
    const listed = new Map(joined.split("\n").filter(Boolean).map((line) => line.split("\t") as [string, string]));
    for (const key of [...told.current.keys()]) if (!listed.has(key)) told.current.delete(key);
    const mark = () => {
      if (document.visibilityState !== "visible") return;
      const fresh = [...listed].filter(([k, at]) => told.current.get(k) !== at);
      if (fresh.length === 0) return;
      for (const [k, at] of fresh) told.current.set(k, at);
      const forget = () => {
        for (const [k, at] of fresh) if (told.current.get(k) === at) told.current.delete(k);
      };
      void seen({ body: { keys: fresh.map(([k]) => k) } }).then((r) => {
        if (!r.ok) forget();
      });
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [joined, seen]);
}

/**
 * Stamp the open item opened (AFK-760): it reads from now on, until its
 * asker sends a new batch. Only an unread one, on a visible page.
 */
function useMarkOpened(item: LeanInboxItem | null, refresh: () => void, notices: readonly { key: string }[] = []) {
  // A notice nobody has opened (AFK-7227) is a History row, read by its own key for History's "N new".
  const notice = item?.notice ? `notice:${item.notice.id}` : null;
  const key = notice ? (notices.some((n) => n.key === notice) ? notice : null) : item && item.unread && item.settled === null ? item.key : null;
  const opened = useWrite("POST", "/api/inbox/opened");
  useEffect(() => {
    if (key === null || !opened) return;
    const open = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", open);
      void opened({ body: { key } }).then((r) => {
        if (r.ok) refresh();
      });
    };
    open();
    document.addEventListener("visibilitychange", open);
    return () => document.removeEventListener("visibilitychange", open);
  }, [key, refresh, opened]);
}

/**
 * A link from before one item stood for each asker (AFK-760): a
 * notification already on a phone opens `?item=question:<id>`. Ask which
 * asker that question is with now, and open that item instead. One no
 * question has is gone (AFK-3103), as a key the Inbox doesn't hold is.
 */
function useOldQuestionKey(key: string | null, setKey: (key: string | null) => void, onGone: () => void): string | null {
  // Why the link's question couldn't be looked up, in failureLine's words, while `?item=` still names it (AFK-8509).
  const [failed, setFailed] = useState<{ key: string; line: string } | null>(null);
  const failure = failed !== null && failed.key === key ? failed.line : null;
  const { tries, reading } = useAgainWhile(failure !== null, key);
  useEffect(() => {
    const id = key?.startsWith("question:") ? key.slice("question:".length) : null;
    if (!key || !id) return;
    let live = true;
    const { signal, end } = attemptSignal();
    void reading((async () => {
      let res: Response;
      try {
        res = await fetch(`/api/inbox/asker?question=${encodeURIComponent(id)}`, { signal });
      } catch (e) {
        const line = await failureLine(e);
        if (live) setFailed({ key, line });
        return;
      }
      if (!live) return;
      // The fence answers 403 for a question it can't place, so it is gone to
      // this reader as surely as a 404 says no question has that id.
      if (res.status === 404 || res.status === 403) return onGone();
      const reply = await readReply<{ key: string }>(res);
      if (!live) return;
      if (!reply.ok) return setFailed({ key, line: reply.line });
      setFailed(null);
      setKey(reply.data.key);
    })());
    return () => {
      live = false;
      end();
    };
  }, [key, setKey, onGone, tries, reading]);
  return failure;
}

/**
 * Yours, Unclaimed, Others' and History (AFK-13843): what is assigned to you
 * or waits on you alone, what waits on you among others with nobody
 * assigned, what waits on someone else, and what has settled. An old
 * `?tab=you` or `?tab=needs` link opens Yours, and `?tab=groups` Unclaimed.
 */
const TABS = ["yours", "unclaimed", "others", "history"] as const;
type InboxTab = (typeof TABS)[number];
type OpenTab = Exclude<InboxTab, "history">;

/** The tabs an older link names, and where each opens now (AFK-13843). */
const OLD_TABS: Record<string, InboxTab> = { you: "yours", needs: "yours", groups: "unclaimed" };

/** The tab `?tab=` names, an older link's read as where its items are now. */
function useInboxTab(): [InboxTab, (next: InboxTab, history?: "push" | "replace") => void] {
  const [tab, set] = useUrlState<InboxTab>("tab", "yours", TABS);
  const old = OLD_TABS[useSearchParams().get("tab") ?? ""];
  return [old ?? tab, set];
}

/**
 * *History*'s rows, a page at a time (AFK-790): read afresh each time the
 * tab is opened, and a page more as it scrolls, never on a nudge, since it
 * grows for good.
 */
function useHistory(active: boolean, productIds: string[] | null, client: string | null) {
  const scoped = productIds === null ? null : productIds.join(",");
  const [items, setItems] = useState<LeanInboxItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Why the first page couldn't be read, in failureLine's words (AFK-4652); a later page that fails says nothing over the rows shown.
  const [failure, setFailure] = useState<string | null>(null);
  const generation = useRef(0);

  const load = useCallback(async (before: string | null) => {
    const mine = generation.current;
    setLoading(true);
    let reply: Response | unknown;
    try {
      const query = [
        ...(before ? [`before=${encodeURIComponent(before)}`] : []),
        // The scope's products (AFK-829), filtered on the server so a page is a page.
        ...(scoped !== null ? [`product=${encodeURIComponent(scoped)}`] : []),
        // And the client it is, which a client's own stay shows at (AFK-2031).
        ...(client !== null ? [`client=${encodeURIComponent(client)}`] : []),
      ];
      const res = await fetch(`/api/inbox/history${query.length > 0 ? `?${query.join("&")}` : ""}`);
      reply = res;
      if (mine !== generation.current) return;
      if (res.ok) {
        const page = (await res.json()) as { items: LeanInboxItem[]; next: string | null };
        if (mine !== generation.current) return;
        setItems((had) => (before && had ? [...had, ...page.items] : page.items));
        setNext(page.next);
        setFailure(null);
        return;
      }
    } catch (e) {
      reply = e;
    } finally {
      if (mine === generation.current) setLoading(false);
    }
    if (before) return;
    const line = await failureLine(reply);
    if (mine === generation.current) setFailure(line);
  }, [scoped, client]);

  useEffect(() => {
    if (!active) return;
    generation.current += 1;
    setItems(null);
    setNext(null);
    setFailure(null);
    void load(null);
  }, [active, load]);

  return { items, next, loading, failure, more: () => (next && !loading ? void load(next) : undefined) };
}

/** What History's pane says for a named row its read found no longer there (AFK-4708). */
const NAMED_GONE = "That item is no longer in History.";

/** A named History row: the row, once read; whether its read is still on its way; why it failed, in failureLine's words; and whether it is gone. */
interface NamedStay {
  item: LeanInboxItem | null;
  pending: boolean;
  failure: string | null;
  gone: boolean;
}

/**
 * The History row a link names, wherever it sits (AFK-3452): a row the
 * loaded pages hold opens from them; any other is read alone by its stay, in
 * the scope's products, and opens as a pane without loading the pages before
 * it. What an ask's or a trust todo's page goes back to once it has settled.
 */
function useNamedStay(key: string | null, loaded: LeanInboxItem[] | null, productIds: string[] | null, client: string | null): NamedStay {
  const scoped = productIds === null ? null : productIds.join(",");
  const stay = key?.startsWith("stay:") ? key.slice("stay:".length) : null;
  const held = loaded?.some((i) => i.key === key) ?? false;
  const wanted = loaded !== null && stay !== null && !held;
  // What the read for `key` answered: its row, or why it failed.
  const [named, setNamed] = useState<{ key: string; item: LeanInboxItem | null; failure: string | null } | null>(null);
  useEffect(() => {
    if (!wanted || !stay || !key) return;
    let live = true;
    const query = [`stay=${encodeURIComponent(stay)}`, ...(scoped !== null ? [`product=${encodeURIComponent(scoped)}`] : []), ...(client !== null ? [`client=${encodeURIComponent(client)}`] : [])];
    const answer = (item: LeanInboxItem | null, failure: string | null) => {
      if (live) setNamed({ key, item, failure });
    };
    fetch(`/api/inbox/history?${query.join("&")}`)
      .then(async (res) => {
        // A refusal, or a reply that isn't afk's JSON, reads in afk's words (AFK-4652).
        const reply = await readReply<{ items: LeanInboxItem[] }>(res);
        if (!reply.ok) return answer(null, reply.line);
        answer(reply.data.items[0] ?? null, null);
      })
      .catch(async (e: unknown) => answer(null, await failureLine(e)));
    return () => {
      live = false;
    };
  }, [wanted, stay, scoped, client, key]);
  const answered = wanted && named?.key === key ? named : null;
  return {
    item: answered?.item ?? null,
    // Until History's first page, or the named row's own read, answers, the pane says Loading… (AFK-4708).
    pending: key !== null && (loaded === null || (wanted && answered === null)),
    failure: answered?.failure ?? null,
    gone: answered !== null && answered.failure === null && answered.item === null,
  };
}

/** Which of the reader's three open tabs an item is in (AFK-13843); a Mac's are all Yours, and a server on the release before says only `tab`. */
function tabOf(i: LeanInboxItem): OpenTab {
  return i.place ?? (i.tab === "groups" ? "unclaimed" : "yours");
}

/**
 * A link names its item, not its tab (AFK-13836): the first time a linked
 * key is found open, the Inbox moves to the tab that holds it, once and by a
 * replace, so an item whose tab changes while it is open stays where it is
 * (AFK-790). Once no item is open, a link to the same one moves again.
 * History is left as it is.
 */
function useLinkOpensItsTab(key: string | null, live: LeanInboxItem | null, tab: InboxTab, setTab: (next: InboxTab, history: "replace") => void) {
  const followed = useRef<string | null>(null);
  const holding = live && tab !== "history" ? tabOf(live) : null;
  useEffect(() => {
    if (key === null) followed.current = null;
    if (holding === null || followed.current === key) return;
    followed.current = key;
    if (holding !== tab) setTab(holding, "replace");
  }, [holding, key, tab, setTab]);
}

export default function InboxView({ scope }: { scope: PageScope }) {
  const { inbox, failure: inboxFailure, refresh } = useInbox();
  const { open, counted } = inboxLists(inbox);
  useMarkSeen(counted);
  const [tab, setTab] = useInboxTab();
  const you = useYou();
  const [key, setKey] = useUrlState("item", null);
  // A link to an item that is no longer open drops `?item=` and says so
  // (AFK-3103), until you open something or leave.
  const [went, setWent] = useState<string | null>(null);
  if (went !== null && key !== null && key !== went) setWent(null);
  const dropGone = useCallback(() => {
    setWent(key);
    setKey(null);
  }, [key, setKey]);
  const linkFailure = useOldQuestionKey(key, setKey, dropGone);
  const compact = useCompact();
  const { size: listWidth, panelRef, separator } = useSplitter(SPLITTER);
  const history = useHistory(tab === "history", scope.productIds, clientAt(scope.scope));

  // Nothing moves under you (AFK-790): the item open in the pane stays
  // listed, its pane live, after it stops needing you, until you open
  // something else or leave the page.
  const live = open?.find((i) => i.key === key) ?? null;
  const [held, setHeld] = useState<LeanInboxItem | null>(null);
  if (live && held !== live) setHeld(live);
  if (!live && held && held.key !== key) setHeld(null);
  const left = !live && held !== null && held.key === key ? held : null;
  const needs = open ? (left ? newestFirstItems([...open, left]) : open) : null;
  useLinkOpensItsTab(key, live, tab, setTab);
  const { tabCount, waiting } = tabCountsOf(counted);
  const onlyGuest = useOnlyGuest();
  // Notices nobody has opened (AFK-7227), in the scope's products: History's "N new".
  const unreadNotices = inbox?.notices?.filter((n) => scope.productIds === null || scope.productIds.includes(n.productId)).length ?? 0;
  const historyLabel = (
    <>
      History
      {unreadNotices > 0 && (
        <>
          {" · "}
          <span className="text-info">{unreadNotices} new</span>
        </>
      )}
    </>
  );

  const openTabs = openTabsFor(onlyGuest, tabCount);
  const list = tab === "history" ? history.items : (needs?.filter((i) => tabOf(i) === tab || i === left) ?? null);
  const named = useNamedStay(tab === "history" ? key : null, history.items, scope.productIds, clientAt(scope.scope));
  const selected =
    tab === "history" ? (history.items?.find((i) => i.key === key) ?? named.item) : (live ?? left);
  useMarkOpened(selected, refresh, inbox?.notices);
  const gone = tab !== "history" && key !== null && !key.startsWith("question:") && inbox !== null && selected === null;
  useDropWhenGone(gone ? key : null, refresh, dropGone);

  const meta =
    tab === "history"
      ? <span className="text-xs text-muted-foreground">newest first, by when it settled</span>
      : <CountsLine counts={tabCount} shown={openTabs} />;

  // A row opened on a phone pushes, so Back (the control's or the browser's)
  // returns to the list; the control names it however the item was reached
  // (AFK-986).
  const openItem = (next: string) => setKey(next, compact ? "push" : "replace");
  const listHref = useHrefWithout("item");
  // A History row's back names History (AFK-7227, board 5 of design 2a3b018a).
  const back = <InPlaceBack label={tab === "history" ? "History" : "Inbox"} href={listHref} onUp={() => setKey(null, "push")} />;
  const switchTab = (next: InboxTab) => {
    if (next === tab) return;
    setWent(null);
    setKey(null);
    setTab(next);
  };

  // The open item names the tab, after the count (AFK-867).
  // A click op's tab says so, as its row does (AFK-10219).
  const tabSelected = selected && <TabTitle selected={selected.ask?.clickOp ? `${CLICK_OP_LABEL} · ${selected.subject}` : selected.subject} count={waiting} />;

  // Below `lg` an item opened is a drill-in over the list (AFK-986), which
  // stays laid out under it, out of reach, so its scroll is where you left it.
  const drilledIn = compact && selected !== null;

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {tabSelected}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" inert={drilledIn}>
        <PageHeader title="Inbox" meta={meta} tabCount={waiting} />
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* The list is a container its rows read their layout from
              (AFK-4643), and never takes the pane below its 480px, even in a
              window narrowed after the drag. */}
          <section
            ref={panelRef}
            aria-label="Inbox items"
            style={{ "--inbox-list-w": `${listWidth}px` } as CSSProperties}
            className="@container/list flex min-h-0 min-w-0 flex-1 flex-col lg:w-[var(--inbox-list-w)] lg:max-w-[calc(100%-481px)] lg:flex-none"
          >
            {compact ? (
              // On a phone, Yours, Unclaimed and Others' split as a segmented
              // control, and History is a link beneath the list (AFK-13843).
              // A Guest with Yours alone has no control (AFK-14304).
              openTabs.length > 1 && (
              <Tabs value={tab} onValueChange={(v) => switchTab(v as InboxTab)} className="shrink-0 px-4 pt-2 pb-1">
                <TabsList aria-label="Inbox" className="w-full">
                  {openTabs.map((t) => (
                    <TabsTrigger key={t} value={t} className="min-h-11 flex-1 px-1 text-sm">
                      {tabText(t, tabCount)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
              )
            ) : (
              <Tabs value={tab} onValueChange={(v) => switchTab(v as InboxTab)} className="shrink-0 border-b border-border px-4 pt-1.5">
                <TabsList variant="line" aria-label="Inbox" className={DESK_TABS}>
                  {openTabs.map((t) => (
                    <TabsTrigger key={t} value={t} className={DESK_TAB}>
                      {tabText(t, tabCount)}
                    </TabsTrigger>
                  ))}
                  <TabsTrigger value="history" className={DESK_TAB}>
                    {historyLabel}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto pb-6">
              {!list ? (
                <Loading failure={tab === "history" ? history.failure : inboxFailure} className="px-4 py-4 text-xs italic" />
              ) : (
                <>
                  {(gone || (went !== null && key === null && tab !== "history")) && (
                    <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
                      That item is no longer waiting on you: it is in History.
                    </p>
                  )}
                  {/* On a phone, with no pane, where the gone line stands (AFK-8509). */}
                  {compact && linkFailure !== null && (
                    <ReadFailed failure={linkFailure} name="This item" className="border-b border-border px-4 py-2 text-xs" />
                  )}
                  {list.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-muted-foreground">
                      {EMPTY[tab]}
                    </p>
                  ) : (
                    <>
                      <Rows items={list} selected={selected?.key ?? null} onOpen={openItem} />
                      {tab === "history" && history.next && <LoadMoreRow onLoad={history.more} loading={history.loading} />}
                    </>
                  )}
                  {compact && (
                    <Button
                      variant="link"
                      className="mx-auto mt-3 flex min-h-11 text-muted-foreground"
                      onClick={() => switchTab(tab === "history" ? "yours" : "history")}
                    >
                      {tab === "history" ? "Back to Yours" : historyLabel}
                    </Button>
                  )}
                </>
              )}
            </div>
          </section>
          {!compact && separator}
          {!compact && (
            <aside
              aria-label={selected ? `${selected.from.lead}: ${selected.subject}` : "Nothing open"}
              className="hidden min-w-0 flex-1 flex-col overflow-hidden lg:flex"
            >
              {selected ? (
                <ItemPane key={selected.key} item={selected} left={selected === left} onActed={refresh} />
              ) : linkFailure !== null ? (
                <ReadFailed failure={linkFailure} name="This item" className="p-6 text-sm" />
              ) : tab === "history" && named.pending ? (
                <Loading failure={history.failure} className="p-6 text-sm text-muted-foreground" />
              ) : tab === "history" && named.failure ? (
                <ReadFailed failure={named.failure} name="This item" className="p-6 text-sm" />
              ) : tab !== "history" && !list ? null : (
                // Until the list is in, the pane says nothing of it: the list
                // beside it reads Loading… or its failure line, and a `?item=`
                // opens once the list holds it (AFK-8506).
                <p className="p-6 text-sm text-muted-foreground">
                  {tab === "history"
                    ? (named.gone ? NAMED_GONE : "Choose an item to see how it settled.")
                    : list && list.length > 0
                      ? "Choose an item to open it."
                      : EMPTY[tab]}
                </p>
              )}
            </aside>
          )}
        </div>
      </div>
      {drilledIn && selected && (
        <div
          className="absolute inset-0 z-20 flex flex-col overflow-hidden bg-background lg:hidden"
          aria-label={`${selected.from.lead}: ${selected.subject}`}
        >
          <ItemPane key={selected.key} item={selected} left={selected === left} onActed={refresh} back={back} />
        </div>
      )}
    </div>
  );
}

/**
 * The open items, and those waiting on the reader (AFK-11897): a device
 * check being set up stays listed, under Being set up, and waits on nobody,
 * so no count takes it and it is never marked seen.
 */
function inboxLists(inbox: LeanInboxPayload | null): { open: LeanInboxItem[] | null; counted: LeanInboxItem[] | null } {
  if (!inbox) return { open: null, counted: null };
  const open = openInboxItems(inbox);
  return { open, counted: open.filter((i) => !beingSetUp(i)) };
}

/** A tab's rows, then, at its foot, the device checks the UX manager is setting up (AFK-11897). */
function Rows({ items, selected, onOpen }: { items: LeanInboxItem[]; selected: string | null; onOpen: (key: string) => void }) {
  return (
    <>
      <ul>
        {items.filter((item) => !beingSetUp(item)).map((item) => (
          <Row key={item.key} item={item} selected={item.key === selected} onOpen={() => onOpen(item.key)} />
        ))}
      </ul>
      <BeingSetUp items={items.filter(beingSetUp)} selected={selected} onOpen={onOpen} />
    </>
  );
}

/** At the foot of the tab that holds them, the device checks the UX manager is setting up (AFK-11897); nothing where there are none. */
function BeingSetUp({ items, selected, onOpen }: { items: LeanInboxItem[]; selected: string | null; onOpen: (key: string) => void }) {
  if (items.length === 0) return null;
  return (
    <>
      <p className="flex items-baseline gap-2 px-4 pt-4 pb-1.5 text-2xs text-muted-foreground">
        <span className="font-medium tracking-wide uppercase">Being set up</span>
        <span className="max-lg:hidden">back at the top, with a notification, when it&rsquo;s ready</span>
      </p>
      <ul aria-label="Being set up">
        {items.map((item) => (
          <Row key={item.key} item={item} selected={item.key === selected} onOpen={() => onOpen(item.key)} />
        ))}
      </ul>
    </>
  );
}

/** What each tab says with nothing in it (AFK-13843). */
const EMPTY: Record<InboxTab, string> = {
  yours: "Nothing is waiting on you.",
  unclaimed: "Nothing is waiting for someone to take it.",
  others: "Nothing is waiting on anyone else.",
  history: "Nothing has left your Inbox yet.",
};

/**
 * Each open tab's count, null until the Inbox is in, and what the badge,
 * the tab's title and the phone's bubble count: Yours plus Unclaimed
 * (AFK-13843).
 */
function tabCountsOf(counted: LeanInboxItem[] | null): { tabCount: Record<OpenTab, number | null>; waiting: number | undefined } {
  const of = (t: OpenTab) => counted?.filter((i) => tabOf(i) === t).length ?? null;
  const tabCount = { yours: of("yours"), unclaimed: of("unclaimed"), others: of("others") };
  return { tabCount, waiting: counted ? tabCount.yours! + tabCount.unclaimed! : undefined };
}

/** A tab's name and its count, once the Inbox is in: "Yours · 4". */
function tabText(t: OpenTab, counts: Record<OpenTab, number | null>): string {
  return counts[t] === null ? TAB_LABEL[t] : `${TAB_LABEL[t]} · ${counts[t]}`;
}

/** The open tabs a reader has: all three, or for a Guest Yours, with Unclaimed only while something there waits on them among others (AFK-14304). */
function openTabsFor(onlyGuest: boolean, counts: Record<OpenTab, number | null>): readonly OpenTab[] {
  if (!onlyGuest) return OPEN_TABS;
  return (counts.unclaimed ?? 0) > 0 ? ["yours", "unclaimed"] : ["yours"];
}

/** The header's counts (AFK-13843): "4 yours · 3 unclaimed · 5 on others", of the tabs shown, nothing until the Inbox is in. */
function CountsLine({ counts, shown = OPEN_TABS }: { counts: Record<OpenTab, number | null>; shown?: readonly OpenTab[] }) {
  if (counts.yours === null) return null;
  const words: Record<OpenTab, string> = { yours: "yours", unclaimed: "unclaimed", others: "on others" };
  return <span className="text-xs text-muted-foreground">{shown.map((t) => `${counts[t]} ${words[t]}`).join(" · ")}</span>;
}

/**
 * The desk tab row (AFK-14437): a column too narrow for it, as at 1024 with
 * the sidebar and an item open, takes a second line between tabs. Each tab
 * keeps its own width and the line's 25px, so a wide column draws the row as
 * before, and the list's 4px foot sets the last line's underline on the
 * border.
 */
const DESK_TABS = "flex-wrap justify-start gap-y-2 pb-1 lg:group-data-horizontal/tabs:h-auto";
const DESK_TAB = "flex-none text-xs lg:h-[25px]";

/** The three open tabs, in order, and their names (AFK-13843). */
const OPEN_TABS: readonly OpenTab[] = ["yours", "unclaimed", "others"];
const TAB_LABEL: Record<OpenTab, string> = { yours: "Yours", unclaimed: "Unclaimed", others: "Others\u2019" };

/** A Do's From is its ref in mono, then its product in grey; anyone else's is a name, then a ref in grey mono. */
function fromParts(item: LeanInboxItem): { lead: string; trail: string | null; byRef: boolean } {
  return { ...item.from, byRef: item.from.trail?.endsWith(" Do") ?? false };
}

/**
 * One of From's parts, its ref led by the icon for what it names (AFK-1838):
 * a Do's lead, an exploration's or a pass's trail. From always names the
 * asker, never the item the row's own glyph names, so the icon never repeats
 * it. The icon rides inside the part's own span, on its line and at its size,
 * so it sits on the ref's capitals and the part still truncates (AFK-2571).
 */
function FromRef({ text, named, className }: { text: string; named: boolean; className: string }) {
  const { lead, ref } = refOfPart(text);
  return (
    <span className={className}>
      {lead}
      {named && <ChipIcon refId={ref} />}
      {ref}
    </span>
  );
}

/** A part of From as the ref it names and any words before it: "for AFK-1234", a placed command's trail (AFK-7220), is "for " and the ref. */
function refOfPart(text: string): { lead: string; ref: string } {
  const placed = /^for (\S+)$/.exec(text);
  return placed && isRef(placed[1]) ? { lead: "for ", ref: placed[1] } : { lead: "", ref: text };
}

/** Which of From's two parts is a ref, if either. */
function fromRefAt(from: { lead: string; trail: string | null; byRef: boolean }): "lead" | "trail" | null {
  if (from.byRef) return "lead";
  return from.trail && isRef(refOfPart(from.trail).ref) ? "trail" : null;
}

/** From as one line, its ref with its icon: the phone's back header and the pane's "from …" chip. */
function FromLine({ item }: { item: LeanInboxItem }) {
  const from = fromParts(item);
  const at = fromRefAt(from);
  if (!at) return <>{fromLine(item)}</>;
  const ref = at === "lead" ? from.lead : refOfPart(from.trail!).ref;
  const icon = <ChipIcon refId={ref} className={INLINE_ICON} />;
  return at === "lead" ? (
    <>
      {icon}
      {fromLine(item)}
    </>
  ) : (
    <>
      {from.lead} {refOfPart(from.trail!).lead}{icon}
      {ref}
    </>
  );
}

/** The chips at the right of a row's subject: how many questions, what it unblocks, when it lapses. */
function Chips({ item }: { item: LeanInboxItem }) {
  const ticked = item.ask?.ticked;
  return (
    <>
      {/* An open ask's ticks (AFK-10866), in the words of its pane's header. */}
      {ticked && (
        <span className="shrink-0 rounded-full bg-card px-[7px] py-px text-[11px] text-muted-foreground ring-1 ring-border ring-inset">
          {ticked.done} of {ticked.of} done
        </span>
      )}
      {item.count > 1 && (
        <span className="shrink-0 rounded-full bg-primary-soft px-[7px] py-px text-[11px] text-primary">{countWords(item)}</span>
      )}
      {/* An amendment that names no earlier decision (AFK-13045), on an opaque ground a selected row's tint can't wash out. */}
      {item.amendment?.newDecision && <NewDecisionChip />}
      {item.unblocks.length > 0 && (
        <span className="shrink-0 rounded-full bg-card px-[7px] py-px text-[11px] text-muted-foreground ring-1 ring-border ring-inset">
          unblocks {item.unblocks.length}
          {/* What waits further down, with the pane's word for it (AFK-1021,
              AFK-3243): the row's link covers the chip, so no title would show. */}
          {item.behind > 0 && <> · <i>+{item.behind} behind</i></>}
        </span>
      )}
      {item.placeNext && item.placeNext.rows > 0 && (
        <span className="shrink-0 rounded-full bg-card px-[7px] py-px text-[11px] text-muted-foreground ring-1 ring-border ring-inset">{item.placeNext.rows} to place</span>
      )}
      {item.due && (
        <span className="shrink-0 rounded-full bg-warning/15 px-[7px] py-px text-[11px] font-medium text-warning">
          due {format(new Date(`${item.due.slice(0, 10)}T12:00:00`), "d MMM")}
        </span>
      )}
    </>
  );
}

/** A row's count chip in its kind's word: "3 questions", or "2 amendments" for a set (AFK-13045). */
function countWords(item: Pick<LeanInboxItem, "count" | "kind">): string {
  return `${item.count} ${item.kind === "amendment" ? "amendments" : "questions"}`;
}

/** The New decision chip (AFK-13045): on a row and in a pane's head, beside the subject. */
function NewDecisionChip() {
  return <span className="shrink-0 rounded-full bg-warning-badge px-[7px] py-px text-[11px] font-medium text-warning">{NEW_DECISION}</span>;
}

/**
 * One item, From · Subject · Time. On desktop it is two lines, as a History
 * row is (AFK-942): the kind, From, the chips and the time, then the whole
 * subject, which wraps rather than being cut, and the snippet, which gives way
 * first. A phone's is three (From and time; subject and snippet; the kind and
 * the chips), and so is a desk row in a list narrowed below 25rem, where the
 * chips and time would crush From (AFK-4643): the list's own width decides,
 * not the window's. Unread is bold with a dot. A History row (AFK-790) is
 * {@link HistoryRow}.
 */
function Row({ item, selected, onOpen }: { item: LeanInboxItem; selected: boolean; onOpen: () => void }) {
  const nav = useAppStatus()?.nav;
  const href = inboxItemHref(item, (id) => nav?.clients.flatMap((c) => c.products).find((p) => p.id === id)?.slug);
  if (item.settled) return <HistoryRow item={item} settled={item.settled} href={href} selected={selected} onOpen={onOpen} />;
  const glyph = glyphOf(item);
  const Icon = glyph.icon;
  const from = fromParts(item);
  const bold = item.unread ? "font-semibold text-foreground" : "";
  const dot = <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${item.unread ? "bg-primary" : "bg-transparent"}`} />;
  const at = fromRefAt(from);
  const lead = (
    <FromRef text={from.lead} named={at === "lead"} className={`min-w-0 truncate ${from.byRef ? "font-mono text-xs" : "text-[13px]"} ${bold}`} />
  );
  // From's grey trail gives way before its lead, but for a placed command's
  // "for AFK-1234" (AFK-7220), whose ref is shown whole.
  const forRef = !!from.trail && refOfPart(from.trail).lead !== "";
  const trail = from.trail && (
    <FromRef
      text={from.trail}
      named={at === "trail"}
      className={`${forRef ? "shrink-0 whitespace-nowrap" : "min-w-0 shrink-[1000] truncate"} text-muted-foreground ${at === "trail" ? "font-mono text-[11px]" : "text-xs"}`}
    />
  );
  // The whole subject, wrapping; the snippet takes what is left of its first line.
  const subjectLine = (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className={`max-w-full shrink-0 text-sm break-words ${bold}`}><RefText linked={false} text={item.subject} /></span>
      <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"><RefText linked={false} text={item.snippet} /></span>
    </span>
  );
  const time = <span className={`text-xs ${item.unread ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{inboxTime(item.at)}</span>;
  return (
    <li data-unread={item.unread ? "true" : undefined} className={rowClass(item, selected)}>
      <Press
        href={href}
        onOpen={onOpen}
        aria-current={selected ? "true" : undefined}
        name={`${fromLine(item)}: ${item.subject}${item.amendment?.newDecision ? ", a new decision" : ""}${item.unread ? ", unread" : ""}`}
      />
      <span className="pointer-events-none flex w-full min-w-0">
        {/* Desktop, in a list at least 25rem wide: two lines. */}
        <span data-layout="desk" className="hidden min-h-11 min-w-0 flex-1 flex-col gap-[3px] px-4 py-2 lg:@min-[25rem]/list:flex">
          <span className="flex min-w-0 items-center gap-1.5">
            {dot}
            <Icon role="img" aria-label={glyph.label} className={`size-3.5 shrink-0 ${glyph.className}`} />
            <span className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap">
              {lead}
              {trail}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
              <Chips item={item} />
              {time}
            </span>
          </span>
          <span className="pl-8">{subjectLine}</span>
          <SetUpLine item={item} desk className="pl-8" />
          {item.why && <RowWhy item={item} className="pl-8 text-[11px] text-muted-foreground" />}
        </span>
        {/* Phone, or a narrow list: From and time, then subject and snippet, then the kind and the chips. */}
        <span data-layout="stacked" className="flex min-h-11 min-w-0 flex-1 flex-col gap-[3px] px-4 py-2.5 lg:@min-[25rem]/list:hidden">
          <span className="flex min-w-0 items-center gap-2">
            {dot}
            {lead}
            {trail}
            <span className="ml-auto shrink-0">{time}</span>
          </span>
          <span className="pl-3.5">{subjectLine}</span>
          <span className="flex min-w-0 items-start gap-2 pl-3.5 text-[11px] text-muted-foreground">
            <KindWord item={item} glyph={glyph} />
            <span className="ml-auto flex flex-wrap justify-end gap-1.5">
              <Chips item={item} />
            </span>
          </span>
        </span>
      </span>
    </li>
  );
}

/** A row's ground: tinted where selected, and greyed while the UX manager sets it up (AFK-11897). */
function rowClass(item: LeanInboxItem, selected: boolean): string {
  const ground = selected ? "bg-primary-soft" : "hover:bg-muted/40";
  return `relative flex border-b border-border/50 ${ground} ${beingSetUp(item) ? "text-muted-foreground" : ""}`;
}

/** A stacked row's third line: why it is the reader's, where its set-up stands (AFK-11897), or its kind. */
function KindWord({ item, glyph }: { item: LeanInboxItem; glyph: { word: string; className: string } }) {
  // It wraps rather than being cut (AFK-13843), so who it waits on reads whole.
  if (item.why) return <RowWhy item={item} className="min-w-0" />;
  if (item.byEye?.setUp) return <SetUpLine item={item} desk={false} className="min-w-0 truncate" />;
  return <span className={glyph.className}>{glyph.word}</span>;
}

/** What each set-up state says on a row at desk, and on a phone's third line (AFK-11897). */
const SET_UP_LINE: Record<ByEyeSetUpState["state"], { desk: (environment: string, at: string) => string; phone: string; className: string }> = {
  being_set_up: { desk: (environment, at) => `The UX manager is setting it up on ${environment}, asked ${clockOf(at)}`, phone: "Being set up", className: "text-muted-foreground" },
  ready: { desk: (_, at) => `Ready to check, set up ${clockOf(at)}`, phone: "Ready to check", className: "text-success" },
  not_set_up: { desk: () => "Not set up", phone: "Not set up", className: "text-warning" },
};

/**
 * Where a device check's set-up stands, on its row (AFK-11897, the design's
 * list boards): being set up, greyed, saying who sets it up and since when;
 * ready in green; not set up in peach. A phone's third line says it short,
 * in place of the kind. Nothing where nobody asked for a set-up.
 */
function SetUpLine({ item, desk, className }: { item: LeanInboxItem; desk: boolean; className: string }) {
  const setUp = item.byEye?.setUp;
  if (!setUp) return null;
  const line = SET_UP_LINE[setUp.state];
  const phone = setUp.state === "being_set_up" ? `${line.phone}, asked ${clockOf(setUp.at)}` : line.phone;
  return (
    <span className={`flex items-center gap-1 text-[11px] ${line.className} ${className}`}>
      {setUp.state === "ready" && <CircleCheck aria-hidden className="size-3 shrink-0" />}
      {desk ? line.desk(item.byEye!.environment, setUp.at) : phone}
    </span>
  );
}

/**
 * A History row (AFK-904): two lines at every width, so that beside a pane at
 * a 1280px window it still reads its whole subject and how it settled. First
 * From and the time, then the subject, which wraps rather than being cut, and
 * the settled line, which drops to a line of its own where it cannot sit
 * beside the subject and only then loses its tail. There is no snippet, and
 * From's grey trail gives way before its lead. *Needs you*'s {@link Row} has
 * the same two lines on desktop, with the snippet in place of the settled line.
 */
function HistoryRow({
  item,
  settled,
  href,
  selected,
  onOpen,
}: {
  item: LeanInboxItem;
  settled: InboxSettled;
  href: string | null;
  selected: boolean;
  onOpen: () => void;
}) {
  const glyph = glyphOf(item);
  const Icon = glyph.icon;
  const from = fromParts(item);
  const you = useYou();
  return (
    <li data-settled="true" className={`relative flex border-b border-border/50 ${selected ? "bg-primary-soft" : "hover:bg-muted/40"}`}>
      <Press href={href} onOpen={onOpen} aria-current={selected ? "true" : undefined} name={`${fromLine(item)}: ${item.subject}, settled`} />
      <span className="pointer-events-none flex w-full min-w-0">
        <span className="flex min-h-11 min-w-0 flex-1 flex-col gap-[3px] px-4 py-2">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <Icon role="img" aria-label={glyph.label} className={`size-3.5 shrink-0 self-center ${glyph.className}`} />
            <FromRef text={from.lead} named={fromRefAt(from) === "lead"} className={`min-w-0 truncate ${from.byRef ? "font-mono text-xs" : "text-[13px]"}`} />
            {from.trail && (
              <FromRef text={from.trail} named={fromRefAt(from) === "trail"} className={`min-w-0 shrink-[1000] truncate text-muted-foreground ${fromRefAt(from) === "trail" ? "font-mono text-[11px]" : "text-xs"}`} />
            )}
            <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">{inboxTime(item.at)}</span>
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-px pl-5">
            <span className="min-w-0 text-sm break-words"><RefText linked={false} text={item.subject} /></span>
            <span className="min-w-0 max-w-full truncate pr-0.5 text-[13px] italic text-muted-foreground"><RefText linked={false} text={settledLine(settled, you?.id ?? null)} /></span>
            <Chips item={item} />
          </span>
        </span>
      </span>
    </li>
  );
}

/**
 * A row's press: an anchor where the item has a page (AFK-835), so ⌘-click
 * and middle-click open that in a tab and hovering shows where, and a plain
 * click opens the item here. One with no page is a button.
 *
 * It is stretched over its row, as Todos' and Backlog's are, and shows
 * nothing itself: the row's From, time, subject, snippet and chips are drawn
 * beneath it. Its name is in words only a screen reader reads, From and the
 * subject first, as the row shows them, and its state after (AFK-2088).
 */
function Press({
  href,
  onOpen,
  name,
  ...rest
}: {
  href: string | null;
  onOpen: () => void;
  name: string;
  "aria-current"?: "true";
}) {
  const className = "absolute inset-0 z-[1] cursor-pointer outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ring)]";
  const children = <span className="sr-only">{name}</span>;
  if (!href) {
    return (
      <button type="button" onClick={onOpen} className={className} {...rest}>
        {children}
      </button>
    );
  }
  return (
    <a
      href={href}
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
      className={className}
      {...rest}
    >
      {children}
    </a>
  );
}
/* --------------------------------------------------------------------------
 * The panes
 * ------------------------------------------------------------------------ */

/**
 * An item's pane. A question's or a stuck item's is its session (AFK-763);
 * the rest keep their own, scrolling inside the pane. `back` is the
 * phone's way back to the list, leading the pane's own header (AFK-986).
 * `onActed` reads the Inbox again, resolving once its read lands: a press
 * awaits it before its word lifts (AFK-11892).
 */
function ItemPane({ item, left = false, onActed, back }: { item: LeanInboxItem; left?: boolean; onActed: () => Promise<unknown>; back?: ReactNode }) {
  // An item in Others' that isn't addressed to the reader reads only (AFK-13843): its presses give way to a line saying who acts.
  const readOnly = item.onlyReads && !item.settled ? readOnlyLine(item.why) : null;
  return (
    <InboxReadOnly value={readOnly}>
      <GuestOrItemPane item={item} left={left} readOnly={readOnly !== null} onActed={onActed} back={back} />
    </InboxReadOnly>
  );
}

/** What an item's pane is handed. */
type PaneBodyProps = { item: LeanInboxItem; left: boolean; readOnly: boolean; onActed: () => Promise<unknown>; back?: ReactNode };

/** An Ask or a question that reached the reader as a Guest opens in a Guest's pane, which names nothing past it (AFK-14304); any other item in ItemPaneBody. */
function GuestOrItemPane(props: PaneBodyProps) {
  const you = useYou();
  const { item, left, onActed, back } = props;
  const asGuest = !left && !!you?.id && !!item.to?.guests?.includes(you.id);
  if (asGuest && item.kind === "ask") return <GuestAskPane item={item} onActed={onActed} back={back} />;
  if (asGuest && item.kind === "question") return <GuestQuestionPane item={item} onActed={onActed} back={back} />;
  return <ItemPaneBody {...props} />;
}

/** A New team's or a Team's pane, each its own, with the why chip grey in Others' (AFK-14974); null for any other item. */
function teamPaneOf({ item, left, readOnly, onActed, back }: PaneBodyProps): ReactNode {
  const others = tabOf(item) === "others";
  const leftLine = left ? LEFT_LINE : null;
  // A proposed team's is its own (AFK-14771): anyone who steers at its client presses it, from Others' too.
  if (item.newTeam && item.client) return <NewTeamPane item={item} readOnly={left || !!item.settled} left={leftLine} others={others} onActed={onActed} back={back} />;
  // A team's item is its own pane (AFK-14296), with the shared Assign…, which names a new holder (AFK-14974); its back row names it, as every item's does.
  if (item.team) return <TeamPane item={item} readOnly={left || !!item.settled || readOnly} left={leftLine} others={others} onActed={onActed} back={back} from={<FromLine item={item} />} />;
  return null;
}

function ItemPaneBody({ item, left, readOnly, onActed, back }: PaneBodyProps) {
  if (item.session && (item.kind === "question" || item.kind === "stuck")) {
    return <SessionItemPane item={item} session={item.session} left={left} readOnly={readOnly} onActed={onActed} back={back} />;
  }
  // A notice's is its own (AFK-7227): the change, the judge's line, the why, and Undo….
  if (item.notice && item.product) return <NoticePane item={item} onActed={onActed} back={back} />;
  const team = teamPaneOf({ item, left, readOnly, onActed, back });
  if (team) return team;
  const Own = ownPaneOf(item);
  if (Own) {
    return <WithAssign item={item} left={left}><Own item={item} readOnly={left || !!item.settled || readOnly} onActed={onActed} back={back} /></WithAssign>;
  }
  const live = !left && !readOnly;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">
          {back}
          <span className="min-w-0 shrink-[5] truncate text-[13px] font-semibold"><FromLine item={item} /></span>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        <p className="px-1 text-xs text-muted-foreground">{item.product?.name ?? item.client?.name ?? "afk"}</p>
        {item.ask && !left ? (
          <AskPane item={item} readOnly={readOnly} onActed={onActed} />
        ) : (
          <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">
            <PaneHead item={item} />
            {!left && item.amendment && <AmendmentBody item={item} onActed={onActed} />}
            {!left && item.amendment && (item.amendment.set ?? [item.amendment]).map((m) => <ApprovalLines key={m.id} gateKey={`amendment:${m.id}`} verb="acceptance" />)}
            {!left && item.held && <HeldBody item={item} onActed={onActed} />}
            {!left && item.guardrail && <RoleOffBody item={item} onActed={onActed} />}
            {!left && item.stuck && <StuckBody item={item} onActed={onActed} />}
            {!left && item.demo && <ReadyBody item={item} />}
            {item.byEye && <ByEyeBody item={item} live={live && !item.settled} onActed={onActed} />}
            {!left && item.alert && !item.credential && <AlertBody item={item} />}
            {!left && item.limit && <LimitBody item={item} />}
            {!left && item.reset && <ResetBody item={item} />}
            {!left && item.credential && <CredentialBody item={item} />}
            {/* An amendment's answers say it in their place. */}
            {readOnly && !left && !item.amendment && <ReadOnlyLineView />}
            {left && <p className="border-t border-border pt-3 text-sm text-muted-foreground">{LEFT_LINE}</p>}
            {item.settled && <SettledLine settled={item.settled} />}
            {item.unblocks.length > 0 && <Unblocks label="Unblocks" needs={item.unblocks} />}
            {item.behind > 0 && <BehindIt item={item} />}
            <InboxAssign item={item} hidden={left} />
          </article>
        )}
      </div>
    </div>
  );
}

/** What a pane of its own is handed: its item, whether it only reads, the read after a press, and the phone's way back. */
type OwnPane = (props: { item: LeanInboxItem; readOnly: boolean; onActed: () => Promise<unknown>; back?: ReactNode }) => ReactNode;

/**
 * The kinds whose pane is their own, each by what its item carries: a
 * proposal's (AFK-1951), the design first, then its conversation; What to
 * place next's (AFK-1952), the run-out, the list and the Roadmap as drawn; a
 * changed journey's (AFK-1862), its recording, what changed it, its steps,
 * and Accept or Redirect at a step; a Do's ask to let a failed recording or
 * still through (AFK-5870); and a todo's still (AFK-1866).
 */
const OWN_PANES: [(item: LeanInboxItem) => unknown, OwnPane][] = [
  [(i) => i.proposal, ProposalPane],
  [(i) => i.placeNext, PlaceNextPane],
  [(i) => i.journey, JourneyPane],
  [(i) => i.letThrough, LetThroughPane],
  [(i) => i.still, StillPane],
];

/** The pane of its own an item opens, where it is a product's and of such a kind. */
function ownPaneOf(item: LeanInboxItem): OwnPane | null {
  if (!item.product) return null;
  return OWN_PANES.find(([has]) => has(item))?.[1] ?? null;
}

/** A pane of its own with Assign… at its foot (AFK-13843), as every other pane has it. */
function WithAssign({ item, left, children }: { item: LeanInboxItem; left: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {children}
      <div className="shrink-0 px-4 pb-3 empty:hidden">
        <InboxAssign item={item} hidden={left} />
      </div>
    </div>
  );
}

/** Where a read-only pane's presses would be (AFK-13843): who acts on it. */
function ReadOnlyLineView() {
  const line = useInboxReadOnly();
  return line ? <p className="border-t border-border pt-3 text-sm text-muted-foreground">{line}</p> : null;
}

/** How a settled item's pane says it settled, naming who acted, "you" to them (AFK-1040). */
function SettledLine({ settled }: { settled: InboxSettled }) {
  const you = useYou();
  const line = settledLine(settled, you?.id ?? null);
  // One full stop: a reason that ends in its own takes none more (AFK-5870).
  return <p className="border-t border-border pt-3 text-sm text-muted-foreground"><RefText text={line} />{/[.!?]$/.test(line) ? "" : "."}</p>;
}

/** An open item that has stopped waiting on you, until you move away (AFK-790). */
const LEFT_LINE = "This is no longer waiting on you. It moves to History when you open something else.";

/** When a question item asked, as its pane says it: "at 13:35" today, "yesterday at 09:10", "on 9 Oct at 16:02". */
function askedWhen(iso: string): string {
  const day = inboxTime(iso);
  const clock = format(new Date(iso), "HH:mm");
  if (day === clock) return `at ${clock}`;
  return `${day === "Yesterday" ? "yesterday" : `on ${day}`} at ${clock}`;
}

/**
 * Whom a question asked, as its pane's line says it (AFK-13843): "you" to
 * an addressee, and to a reader who only reads it in Others', the people it
 * was asked of by name.
 */
function askedWhom(item: LeanInboxItem, youId: string | null, readOnly: boolean): string {
  if (!readOnly) return "you";
  const to = item.to;
  const people = to?.to ? [to.to] : (to?.who ?? []).filter((p) => p.id !== youId);
  const names = people.map((p) => p.name);
  if (names.length === 0) return to?.owner?.name ?? "someone";
  return names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** What a question item did, as its pane's line says it: "asked Jo Bell a question", "handed you a command to run". */
function askedWhat(item: LeanInboxItem, question: NonNullable<LeanInboxItem["question"]>, whom: string): string {
  if (item.count !== 1) return `asked ${whom} ${item.count} questions`;
  // A stored command (AFK-890) is handed over rather than asked.
  if (question.command) return `handed ${whom} a command to run`;
  if (question.card?.tool === DRAFTED_TODO_CARD) return `drafted a todo for ${whom} to file`;
  return question.card ? `asked ${whom} to accept a change` : `asked ${whom} a question`;
}

/** The line under a session pane's title: when it asked, or how it stuck, or how it was settled. */
function sessionByline(item: LeanInboxItem, youId: string | null, readOnly = false): string {
  if (item.settled) return `${settledLine(item.settled, youId)}.`;
  if (item.question) {
    const what = askedWhat(item, item.question, askedWhom(item, youId, readOnly));
    // Whether the reader was in the conversation is the addressee's line alone.
    const asked = `${what} ${askedWhen(item.at)}${readOnly ? "" : " · you weren't in the conversation"}`;
    if (!item.question.forwardedBy) return asked;
    // A command the ops manager placed (AFK-7220) went to it first.
    return `${asked} · ${item.question.forwardedBy} ${item.question.command ? "placed it" : "passed it on"}`;
  }
  return byline(item);
}

/**
 * A question's or a stuck item's pane: the asking session itself (AFK-763,
 * Decided 6), under a header saying who it is from, what the session is,
 * and when it asked, with *Open session*. The transcript follows to its end,
 * where the stored card waits, answered there as on the session page. A
 * stuck one keeps *Revive* and *End it* in the header; a settled one is the
 * transcript alone, with nothing to write.
 */
function SessionItemPane({
  item,
  session,
  left,
  readOnly,
  onActed,
  back,
}: {
  item: LeanInboxItem;
  session: NonNullable<LeanInboxItem["session"]>;
  left: boolean;
  /** An item in the reader's Others' that isn't addressed to them (AFK-13843). */
  readOnly: boolean;
  onActed: () => void;
  back?: ReactNode;
}) {
  const from = fromParts(item);
  const settled = item.settled !== null;
  const you = useYou();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={`flex shrink-0 flex-col gap-1.5 border-b border-border pb-3 ${back ? "px-4 pt-1" : "px-[18px] pt-3.5"}`}>
        <div className="flex min-w-0 items-center gap-2">
          {back}
          {/* The sender gives way before the back does (AFK-986): a Do's
              product, then a name, truncate while "‹ Inbox" stays whole. */}
          <FromRef text={from.lead} named={fromRefAt(from) === "lead"} className={from.byRef ? "shrink-0 font-mono text-xs font-semibold" : "min-w-0 shrink-[5] truncate text-[13px] font-semibold"} />
          {from.trail && (
            <FromRef text={from.trail} named={fromRefAt(from) === "trail"} className={
                fromRefAt(from) === "trail"
                  ? "shrink-0 font-mono text-[11px] text-muted-foreground"
                  : `min-w-0 truncate text-xs text-muted-foreground ${from.byRef ? "flex-1" : ""}`
              } />
          )}
          {session.href && (
            <Link
              href={session.href}
              className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline lg:min-h-0"
            >
              Open session
              <ArrowRight aria-hidden className="size-3" />
            </Link>
          )}
        </div>
        <h2 className="line-clamp-2 text-[15px] font-medium leading-snug max-lg:text-sm">{session.title || item.title}</h2>
        <p className="text-2xs text-muted-foreground">{left ? LEFT_LINE : <RefText text={sessionByline(item, you?.id ?? null, readOnly)} />}</p>
        {item.why && !settled && !left && <InboxWhyChip why={item.why} others={tabOf(item) === "others"} />}
        {item.stuck && !settled && !left && <StuckRows item={item} stuck={item.stuck} readOnly={readOnly} onActed={onActed} />}
        {/* An approval card's Assign… (AFK-13841): its group's, recorded per card. */}
        <InboxAssign item={item} hidden={left} />
      </header>
      <div className="min-h-0 flex-1">
        {/* Only the pane says a Delivery holds afk's next release (AFK-14846); the session's own page leaves its card as asked. */}
        <InInboxPane.Provider value={true}>
          <SessionPanel key={session.id} sessionId={session.id} readOnly={settled} onRevived={onActed} />
        </InInboxPane.Provider>
      </div>
    </div>
  );
}

/** A row's last line as the reader reads it, "you" naming them (AFK-13843), an Ask's saying where its person stands (AFK-14300). */
function RowWhy({ item, className }: { item: LeanInboxItem; className: string }) {
  const youId = useYou()?.id ?? null;
  return (
    <span className={className}>
      <AskRowWhy item={item} youId={youId} line={rowWhy(item, youId)} />
    </span>
  );
}

/**
 * A row's last line: why it is in its tab, naming who it waits on, with an
 * approval's count where it needs more than one (AFK-1041), and on a shared
 * or assigned one who has seen it and how long it has waited (AFK-13843):
 * "Waiting on Policy approvers: you, Jo Bell · seen by Jo Bell · 2 h".
 */
function rowWhy(item: LeanInboxItem, youId: string | null): string {
  if (!item.why) return "";
  const gate = item.gate ?? item.held?.state;
  const seen = seenLine(item, youId);
  return [
    item.why,
    ...(gate && gate.needed > 1 ? [`${gate.approvals.length} of ${gate.needed} approved`] : []),
    ...(seen ? [seen] : []),
    ...(seen || item.to?.assigned ? [waitedFor(item.at)] : []),
  ].join(" · ");
}

/**
 * A held setting (AFK-1041, ADR 0079): a change that loosens a guardrail,
 * waiting for a Guardrail approver other than the person who asked. It
 * follows the delivery card on *Inbox: what is waiting on your groups*: what
 * it changes and from what, who asked, the approvals so far, and Approve or
 * Decline. Its asker sees Withdraw instead.
 */
function HeldBody({ item, onActed }: { item: LeanInboxItem; onActed: () => Promise<unknown> }) {
  const h = item.held!;
  const you = useYou();
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  // The press whose write is out: it reads Approving…, Declining… or Withdrawing… until afk answers.
  const [busy, setBusy] = useState<"approve" | "decline" | "withdraw" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const mine = !!you && h.askedBy?.id === you.id;
  const short = h.group ? `${ROLE_OR_GROUP_LABEL[h.group].replace(/ approver$/, "")} approvals` : null;
  // Anyone's to press, as the route says: it judges the approver group itself.
  const decide = useWrite("POST", `/api/held-settings/${encodeURIComponent(h.id)}`);
  const withdrawSend = useWrite("DELETE", `/api/held-settings/${encodeURIComponent(h.id)}`);

  async function answer(approve: boolean) {
    if (!decide) return;
    setBusy(approve ? "approve" : "decline");
    setSaid(null);
    const res = await decide<{ error?: string; waiting?: string }>({
      body: { approve, ...(approve ? {} : { note }) },
    });
    if (!res.ok) {
      setBusy(null);
      return setSaid(res.line);
    }
    // Approving… or Declining… stands until the Inbox is read back with the setting settled.
    if (!res.data.waiting) await onActed();
    setBusy(null);
    if (res.data.waiting) setSaid(`Recorded: ${res.data.waiting}.`);
  }

  async function withdraw() {
    if (!withdrawSend) return;
    setBusy("withdraw");
    const res = await withdrawSend<{ error?: string }>();
    if (!res.ok) {
      setBusy(null);
      return setSaid(res.line);
    }
    // Withdrawing… stands until the Inbox is read back without the ask.
    await onActed();
    setBusy(null);
  }

  const others = h.state.approvers.filter((a) => a.id !== h.askedBy?.id);
  const yours = you ? h.state.approvers.find((a) => a.id === you.id) : null;
  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3 text-sm">
        <p>
          {h.what === "egress_add" && h.egress
            ? `${h.scope}'s sessions would reach ${h.egress.port === 443 ? h.egress.host : `${h.egress.host}:${h.egress.port}`}: ${h.egress.lines.join(". ")}.${h.egress.why ? ` Why: ${h.egress.why}` : ""}`
            : h.what === "egress_ci"
            ? `${h.scope}'s sessions could read GitHub Actions runs and logs there, with a read-only token afk stores and puts in for them.`
            : h.what === "guardrail_hold"
            ? `A landing on ${h.scope} that changes a file fencing its sessions would land without waiting for the Security lead's verdict.`
              : h.what === "siem_export"
                ? h.siem?.to
                  ? `${h.scope.endsWith("s") ? `${h.scope}'` : `${h.scope}'s`} record would go to the collector at ${h.siem.to}${h.siem.from ? `, instead of ${h.siem.from}` : ""}: session events, tool calls, decisions, landings, deliveries and gateway requests, redacted.`
                  : `${h.scope.endsWith("s") ? `${h.scope}'` : `${h.scope}'s`} record would stop going to the collector at ${h.siem?.from ?? "the SIEM"}, and anything not yet sent would be dropped. The SIEM would see nothing more of it.`
              : h.what === "metrics_export"
                ? h.metrics?.to
                  ? `afk's health metrics would go to the collector at ${h.metrics.to}${h.metrics.from ? `, instead of ${h.metrics.from}` : ""}: sessions, clocks, landings, deliveries, cells, spend and routes, as figures that name no client, product, todo, session or person.`
                  : `afk's health metrics would stop going to the collector at ${h.metrics?.from ?? "the current address"}, so whoever is on call would see nothing more of afk there.`
              : h.what === "record_retention"
                ? `Each day, months of session events older than ${h.value} months would be deleted, with the CLI logs of todos that have closed. They can't be brought back.`
              : h.what === "provider_only"
            ? h.value === "on"
              ? "Every role would then come from the identity provider's groups, and none could be added in afk. Roles added in afk stop counting at once."
              : "Roles added in afk would count again, beside those from the identity provider's groups."
            : `${short} on ${h.scope} would go from ${h.was} to ${h.value}. ${h.value === "1" ? "One person could then approve alone." : `${h.value} different people would then have to approve.`}`}
        </p>
        <p className="text-xs text-muted-foreground">
          Asked for by {mine ? "you" : h.askedByName}. It needs a Guardrail approver other than {mine ? "you" : h.askedByName}
          {others.length ? `: ${others.map((a) => (a.id === you?.id ? "you" : a.name)).join(", ")}` : ", and nobody else is one yet"}.
        </p>
        {h.state.needed > 1 && (
          <p className="text-xs text-muted-foreground">
            {h.state.approvals.length} of {h.state.needed} approved{h.state.approvals.length ? ` · ${h.state.approvals.map((a) => a.name).join(", ")}` : ""}.
          </p>
        )}
      </div>
      <HeldPresses
        mine={mine}
        declining={declining}
        onDeclining={setDeclining}
        note={note}
        onNote={setNote}
        busy={busy}
        answer={answer}
        withdraw={withdraw}
        said={said}
        recordedAs={yours ? `Your approval is recorded as ${you?.name}, Guardrail approver.` : "Only Guardrail approvers can approve it."}
      />
    </>
  );
}

/** What the board said back to a press, where it said anything. */
function SaidLine({ said }: { said: string | null }) {
  return said ? <p className="text-xs text-muted-foreground">{said}</p> : null;
}

/**
 * A held setting's presses (AFK-1041): Withdraw for its asker, Approve or
 * Decline… for anyone else, with whom an approval is recorded as; none in a
 * pane its reader only reads (AFK-13843), whose own line says who acts.
 */
function HeldPresses({
  mine,
  declining,
  onDeclining,
  note,
  onNote,
  busy,
  answer,
  withdraw,
  said,
  recordedAs,
}: {
  mine: boolean;
  declining: boolean;
  onDeclining: (on: boolean) => void;
  note: string;
  onNote: (note: string) => void;
  busy: "approve" | "decline" | "withdraw" | null;
  answer: (approve: boolean) => Promise<void>;
  withdraw: () => Promise<void>;
  /** What the board said back to the last press, above whom an approval is recorded as. */
  said: string | null;
  recordedAs: string;
}) {
  if (useInboxReadOnly() !== null) return null;
  const saidLine = <SaidLine said={said} />;
  if (mine) {
    return (
      <>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void withdraw()} disabled={busy !== null} focusableWhenDisabled>
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw"}
          </Button>
        </div>
        {saidLine}
      </>
    );
  }
  return (
    <>
      {declining ? (
        <div className="flex flex-col gap-2">
          <Textarea value={note} onChange={(e) => onNote(e.target.value)} placeholder="Why not" rows={2} />
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void answer(false)} disabled={busy !== null || !note.trim()} focusableWhenDisabled>
              {busy === "decline" ? "Declining…" : "Decline"}
            </Button>
            <Button variant="ghost" onClick={() => onDeclining(false)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void answer(true)} disabled={busy !== null} focusableWhenDisabled>
            {busy === "approve" ? "Approving…" : "Approve"}
          </Button>
          <Button variant="outline" onClick={() => onDeclining(true)} disabled={busy !== null}>
            Decline…
          </Button>
        </div>
      )}
      {saidLine}
      <p className="text-xs text-muted-foreground">{recordedAs}</p>
    </>
  );
}

/**
 * A held change nothing can judge, because its product's Security lead is
 * off (AFK-2863): the product and the change in words, never its diff, and
 * the one press that switches the role on, after which the role judges it.
 * No person answers the change itself.
 */
function RoleOffBody({ item, onActed }: { item: LeanInboxItem; onActed: () => Promise<unknown> }) {
  const g = item.guardrail!;
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const product = item.product?.name ?? "this product";
  // Switching a role on is an Admin's of the product, as the route's need says; never in a pane its reader only reads (AFK-13843).
  const send = useWrite("PATCH", `/api/products/${encodeURIComponent(g.productId)}/roles`, g.productId);
  const readOnly = useInboxReadOnly() !== null;

  async function switchOn() {
    if (!send) return;
    setBusy(true);
    setSaid(null);
    const res = await send<{ error?: string }>({
      body: { role: "security_lead", on: true },
    });
    if (!res.ok) {
      setBusy(false);
      return setSaid(res.line);
    }
    // Switching on… stands until the Inbox is read back with the role on.
    await onActed();
    setBusy(false);
  }

  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3 text-sm">
        <p>
          <RefText text={`${item.ref ?? "A session"}'s change is held: ${g.change}.`} />
        </p>
        <p>
          Only {product}&rsquo;s Security lead judges a change that fences {product} sessions, under the Security standard, and the lead is off, so
          nobody can judge this one. Switched on, the lead judges it, and the change lands or is refused on that verdict.
        </p>
      </div>
      {send && !readOnly && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void switchOn()} disabled={busy} focusableWhenDisabled>
            {busy ? "Switching on…" : "Switch on"}
          </Button>
        </div>
      )}
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
    </>
  );
}

/**
 * A stuck session's rows in its pane's head: how it stopped, what its park
 * left ahead, its presses, or, in a pane its reader only reads (AFK-13843),
 * who acts, and its Assign…, which changes the work's owner as the
 * question's does from its card.
 */
function StuckRows({ item, stuck, readOnly, onActed }: { item: LeanInboxItem; stuck: NonNullable<LeanInboxItem["stuck"]>; readOnly: boolean; onActed: () => void }) {
  return (
    <>
      {stuck.stopped && <StoppedLine stopped={stuck.stopped} />}
      {stuck.ahead && <AheadLine ahead={stuck.ahead} />}
      {readOnly ? <p className="text-xs text-muted-foreground">{readOnlyLine(item.why)}</p> : <StuckActions item={item} onActed={onActed} />}
      {stuck.sessionId && <StuckAssign item={item} sessionId={stuck.sessionId} />}
    </>
  );
}

/** A stuck session's Assign… in its pane's head (AFK-13843): whom its work is owned by, by the session's owner route. */
function StuckAssign({ item, sessionId }: { item: LeanInboxItem; sessionId: string }) {
  const { shown, keep } = useKeptOwner(item.to?.owner ?? null);
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">{shown ? `${shown.name} owns ${item.ref ?? "this work"}.` : `Nobody owns ${item.ref ?? "this work"} yet.`}</span>
      <AssignWork owner={shown} scope={ownerScopeOf(item) ?? { kind: "all" }} endpoint={`/api/sessions/${encodeURIComponent(sessionId)}/owner`} onChanged={keep} />
    </div>
  );
}

const CHIP: Record<InboxKind, string> = {
  ask: "Ask",
  question: "Question",
  amendment: "Ops policy amendment",
  stuck: "Stuck",
  demo: "Kick-off",
  by_eye: "Device check",
  alert: "Platform alert",
  held: "Held setting",
  guardrail: "Guardrail change",
  limit: "Out of usage",
  reset: "Use a reset",
  proposal: "Proposal",
  place_next: "Plan",
  journey: "Journey",
  still: "Still",
  let_through: "Let-through",
  team: "Team",
  new_team: "New team",
};

function PaneHead({ item }: { item: LeanInboxItem }) {
  const glyph = glyphOf(item);
  const Icon = glyph.icon;
  const chip =
    item.question
      ? <>{`${item.question.command ? "Command" : item.question.card ? cardKind(item.question.card.tool, item.question.card.proposal) : "Question"}${item.count > 1 ? ` · 1 of ${item.count}` : ""} · from `}<FromLine item={item} /></>
      : item.stuck
        ? `Stuck · ${STUCK_CHIP[item.stuck.why]}`
        : item.kind === "amendment"
          ? item.subject
          : isCredentialItem(item)
            ? "Model account"
            : item.limit?.reason
              ? "Account held"
              : item.ask?.clickOp
                ? CLICK_OP_LABEL
                : ((CHIP as Partial<Record<string, string>>)[item.kind] ?? "Item");
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Icon aria-hidden className={`size-3.5 ${glyph.className}`} />
        {/* An ask's and an amendment's glyph names the item its ref is, so
            the chip doesn't repeat it (AFK-1836). */}
        {item.ref && <RefChip refId={item.ref} icon={item.kind !== "ask" && item.kind !== "amendment"} />}
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">{chip}</span>
        {item.amendment?.newDecision && <NewDecisionChip />}
        {item.why && !item.settled && <InboxWhyChip why={item.why} others={tabOf(item) === "others"} />}
      </div>
      <h2 className="text-[15px] font-medium leading-snug"><RefText text={item.question?.question ?? item.title} /></h2>
      <p className="text-2xs text-muted-foreground"><RefText text={byline(item)} /></p>
    </div>
  );
}

const STUCK_CHIP: Record<NonNullable<LeanInboxItem["stuck"]>["why"], string> = {
  parked: "nothing will wake it",
  stalled: "it stalled",
  asking: "it asked you",
  permission: "a permission prompt is open",
  talking: "you're talking to it",
  holding: "it ended holding a loose end",
};

function byline(item: LeanInboxItem): string {
  const ago = age(item.at);
  const when = ago === "just now" ? ago : `${ago} ago`;
  if (item.question) {
    const by = `${item.question.command ? "handed over" : item.question.card?.tool === DRAFTED_TODO_CARD ? "drafted" : item.question.card ? "proposed" : "asked"} by ${fromLine(item)} · ${when}`;
    // A command or a hand-over the ops manager placed (AFK-7220) already names it as the sender.
    return item.question.forwardedBy && !placedCommand(item.question) ? `${by} · ${item.question.forwardedBy} passed it on` : by;
  }
  // A first draft is drawn or drafted by its role (AFK-3547); a change is brought.
  // A set is brought by each role that filed a member, once each (AFK-13045).
  if (item.amendment?.set) return `brought by ${andList([...new Set(item.amendment.set.map((m) => `the ${AMENDMENT_ROLE[m.document]}`))])} · ${when}`;
  if (item.amendment) return `${item.amendment.creates ? (item.amendment.document === "architect" ? "drawn" : "drafted") : "brought"} by the ${AMENDMENT_ROLE[item.amendment.document]} · ${when}`;
  if (item.stuck) {
    if (item.stuck.why === "parked") {
      // Its newest session stopped on an error (AFK-6041): its runner died, or something else did.
      if (item.stuck.stopped) return item.stuck.stopped.runner ? `the Do's runner died ${when} · afk didn't bring it back` : `the Do stopped on an error ${when}`;
      // Parked by afk from its rest (AFK-2973): it says what it was parked after.
      if (item.stuck.parkedBy) return `the Do parked by afk ${when}, ${PARKED_AFTER[item.stuck.parkedBy]}`;
      return `the Do parked ${when} · no rest, no wait, and no question for you`;
    }
    if (item.stuck.why === "holding") {
      const from = item.stuck.finding?.todo ? ` from ${item.stuck.finding.todo}` : "";
      // Any session may hold one, and its ref may be an exploration's.
      return `this session ended holding a loose end${from} · ${when}`;
    }
    // A Do has its todo; an exploration has a ref of its own, and is no Do (AFK-13839).
    return `${item.stuck.todoId ? "the Do" : "this session"} ${STUCK_WORD[item.stuck.why]} · ${when}`;
  }
  if (item.demo) return `prepared ${when}`;
  // The pane's own first line names where it looks, linked (AFK-11897).
  if (item.byEye) return `put ${when}`;
  return when;
}

/** An ask opens I2's own pane (AFK-684): the same one Backlog and a ref chip open, with no actions where its reader only reads it (AFK-13843). */
function AskPane({ item, readOnly, onActed }: { item: LeanInboxItem; readOnly: boolean; onActed: () => void }) {
  return (
    <>
      {item.behind > 0 ? <AskPaneBehind item={item} readOnly={readOnly} onActed={onActed} /> : <AskDetail item={item} readOnly={readOnly} onActed={onActed} behind={[]} />}
      {readOnly && <ReadOnlyLineView />}
      {/* Its Assign… (AFK-13841): whose it is, among the Admins. */}
      <InboxAssign item={item} />
    </>
  );
}

/** An ask's pane with work behind it, which it reads as it opens. */
function AskPaneBehind({ item, readOnly, onActed }: { item: LeanInboxItem; readOnly: boolean; onActed: () => void }) {
  const { behind, failure } = useBehind(item);
  return <AskDetail item={item} readOnly={readOnly} onActed={onActed} behind={behind} behindFailure={failure} />;
}

/** The item carries only the ask's ref and title (AFK-2116): the pane reads the todo and its reading from `GET /api/todos/[id]` as it opens. */
function AskDetail({ item, readOnly, onActed, behind, behindFailure = null }: { item: LeanInboxItem; readOnly: boolean; onActed: () => void; behind: TodoNeed[] | null; behindFailure?: string | null }) {
  const actions = useTodoActions(onActed);
  return (
    <TodoDetail todo={{ ref: item.ref!, title: item.title }} actions={readOnly ? null : actions} behind={behind} behindFailure={behindFailure} />
  );
}

/**
 * The list an item's *+M* counts (AFK-1021), read as its pane opens
 * (AFK-1774): the item carries only how many, since on a chain of needs
 * every item's list is the whole chain below it. Null until the read
 * answers, with why a first read failed, so nothing claims the list before
 * it comes (AFK-8506).
 */
function useBehind(item: LeanInboxItem): { behind: TodoNeed[] | null; failure: string | null } {
  const { data, failure } = useDetail<{ behind?: TodoNeed[] }>(`/api/todos/${encodeURIComponent(item.ref ?? "")}/needs?behind=1`);
  return { behind: data ? (data.behind ?? []) : null, failure };
}

/** A pane's *Behind it*: Loading… in its place until its list has come, the shared line once the read fails (AFK-8506). */
function BehindIt({ item }: { item: LeanInboxItem }) {
  const { behind, failure } = useBehind(item);
  if (behind === null) return <Loading className="border-t border-border pt-2.5" failure={failure} name="What it unblocks" />;
  return behind.length > 0 ? <Unblocks label="Behind it" needs={behind} /> : null;
}
