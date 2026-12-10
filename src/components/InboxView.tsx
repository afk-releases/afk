"use client";

import { releaseRefWords } from "@/lib/contract-words";
import { ArchitectureChange, TextFold } from "./ArchitectureViews";
import { AMENDMENT_ROLE, AmendmentAnswers } from "./AmendmentAnswer";
import { FirstDraftBody, RewriteBody, RewriteSettled } from "./FirstDraftBody";
import { AgreementTerms } from "./AgreementCard";
import { TextDiff } from "./TextDiff";
import { NoticePane } from "./NoticePane";
import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { format } from "date-fns/format";
import { boardFormat, dayOfKey } from "@/lib/board-calendar";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import {
  ArrowRight,
  Check,
  CircleHelp,
  TerminalSquare,
  CircleCheck,
  CirclePause,
  CornerDownRight,
  ExternalLink,
  Gauge,
  KeyRound,
  ListChecks,
  MousePointerClick,
  Minus,
  Presentation,
  RotateCcw,
  Route,
  RouteOff,
  ImageOff,
  Image as ImageIcon,
  Lightbulb,
  ListOrdered,
  LoaderCircle,
  MonitorSmartphone,
  Scale,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { beingSetUp, newestFirstItems, type ByEyeItem, type ByEyeSetUpState, type LeanInboxPayload, openInboxItems, type AmendmentDecisionView, type AmendmentDetail, type LeanInboxItem, type InboxSettled, type ParkedWhy, type ParkedAhead, type ParkedError } from "@/lib/domain/activity";
import { AmendmentTool } from "./AmendmentTool";
import { NEW_DECISION, type AmendedDocument } from "@/lib/domain/amendments";
import { SIGNED_ROLE_DOCS, WORKING_AGREEMENT_TITLE } from "@/lib/domain/sessions";
import { andList } from "@/lib/pace-words";
import { accountAnchor, credentialNoun, refuserOf } from "@/lib/domain/clients";
import { credentialName } from "@/lib/account-stop";
import { ROLE_OR_GROUP_LABEL, type InboxKind } from "@/lib/domain/delivery-chains";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { ROLE_TAB, RELATIONSHIP_KIND_LABEL, type ConsultationAsk } from "@/lib/domain/sessions";
import { type TodoNeed } from "@/lib/domain/todos";
import { DRAFTED_TODO_CARD, PARKED_AFTER } from "@/lib/transcript";
import { aheadOnCardParts, aheadOnRevive, type CardPart } from "@/lib/park-ahead-words";
import { attemptSignal, failureLine, readReply, useAgainWhile, useDetail, useDropWhenGone, useUrlState } from "@/lib/client-data";
import { cardKind } from "@/lib/stored-card";
import { CLICK_OP_LABEL } from "@/lib/click-op";
import { NOT_SET_UP } from "@/lib/by-eye-words";
import { placedCommand } from "@/lib/domain/cards";
import { fromLine, inboxItemHref, inboxTime, settledLine } from "@/lib/inbox-format";
import { hiddenLine } from "@/lib/hidden-line";
import { isRef } from "@/lib/refs";
import { useWrite, useWriter } from "./useWrite";
import { failureOf, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { plainClick } from "./EpicPill";
import { useInbox } from "./InboxProvider";
import { useAppStatus } from "./StatusProvider";

import { SITTING_STAGE } from "./RoleTab";
import { useTodoActions } from "./useTodoActions";
import Loading, { ReadFailed } from "./Loading";
import LoadMoreRow from "./LoadMoreRow";
import Markdown, { NewTabWords } from "./Markdown";
import PageHeader from "./PageHeader";
import { InPlaceBack, useHrefWithout } from "./BackControl";
import { useSplitter } from "./Splitter";
import TabTitle from "./TabTitle";
import { useYou } from "./you-context";
import RefChip, { ChipIcon, INLINE_ICON } from "./RefChip";
import { Unblocks } from "./Unblocks";
import SessionPanel from "./SessionPanel";
import ApprovalLines from "./ApprovalLines";
import TodoDetail from "./TodoDetail";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clientAt, roleHref, type PageScope } from "@/lib/scope";
import RefText from "./RefText";
import StepText from "./StepText";
import { ProposalPane } from "./ProposalPane";
import { JourneyPane } from "./JourneyPane";
import { StillPane } from "./StillPane";
import { LetThroughPane } from "./LetThroughPane";
import { PlaceNextPane } from "./PlaceNextPane";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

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
};

/**
 * An item's glyph, and one for a kind this release doesn't know: a later
 * release's, read by a tab that hasn't reloaded (2.5). An account's
 * credential item is an alert that wears a key (AFK-1983), and a signed
 * document's first draft is an amendment that says so (AFK-3641).
 */
function glyphOf(item: LeanInboxItem): { icon: LucideIcon; label: string; word: string; className: string } {
  if (item.credential) return { icon: KeyRound, label: "Model account", word: "Account", className: "text-destructive" };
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
 * For you, Your groups and History (AFK-1040): what is yours alone, what any
 * of a group you're in may answer, and what has settled. An old `?tab=needs`
 * link opens For you.
 */
const TABS = ["you", "groups", "history"] as const;
type InboxTab = (typeof TABS)[number];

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

export default function InboxView({ scope }: { scope: PageScope }) {
  const { inbox, failure: inboxFailure, refresh } = useInbox();
  const { open, counted } = inboxLists(inbox);
  useMarkSeen(counted);
  const [tab, setTab] = useUrlState<InboxTab>("tab", "you", TABS);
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
  // Each item is in one of the reader's two open tabs (AFK-1040); a Mac's
  // are all For you.
  const tabOf = (i: LeanInboxItem) => i.tab ?? "you";
  const forYou = counted?.filter((i) => tabOf(i) === "you") ?? null;
  const forGroups = counted?.filter((i) => tabOf(i) === "groups") ?? null;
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
      : forYou && forGroups && (
          <span className="text-xs text-muted-foreground">
            {forYou.length} for you · {forGroups.length} for your groups
          </span>
        );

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
  const tabSelected = selected && <TabTitle selected={selected.ask?.clickOp ? `${CLICK_OP_LABEL} · ${selected.subject}` : selected.subject} count={forYou?.length} />;

  // Below `lg` an item opened is a drill-in over the list (AFK-986), which
  // stays laid out under it, out of reach, so its scroll is where you left it.
  const drilledIn = compact && selected !== null;

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {tabSelected}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" inert={drilledIn}>
        <PageHeader title="Inbox" meta={meta} tabCount={forYou?.length} />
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
              // On a phone, For you and Your groups split as a segmented
              // control, and History is a link beneath the list (AFK-1040).
              <Tabs value={tab} onValueChange={(v) => switchTab(v as InboxTab)} className="shrink-0 px-4 pt-2 pb-1">
                <TabsList aria-label="Inbox" className="w-full">
                  <TabsTrigger value="you" className="min-h-11 flex-1 text-sm">
                    For you{forYou ? ` · ${forYou.length}` : ""}
                  </TabsTrigger>
                  <TabsTrigger value="groups" className="min-h-11 flex-1 text-sm">
                    Your groups{forGroups ? ` · ${forGroups.length}` : ""}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            ) : (
              <Tabs value={tab} onValueChange={(v) => switchTab(v as InboxTab)} className="shrink-0 border-b border-border px-4 pt-1.5">
                <TabsList variant="line" aria-label="Inbox">
                  <TabsTrigger value="you" className="text-xs">
                    For you{forYou ? ` · ${forYou.length}` : ""}
                  </TabsTrigger>
                  <TabsTrigger value="groups" className="text-xs">
                    Your groups{forGroups ? ` · ${forGroups.length}` : ""}
                  </TabsTrigger>
                  <TabsTrigger value="history" className="text-xs">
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
                      onClick={() => switchTab(tab === "history" ? "you" : "history")}
                    >
                      {tab === "history" ? "Back to For you" : historyLabel}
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

/** What each tab says with nothing in it (AFK-1040). */
const EMPTY: Record<InboxTab, string> = {
  you: "Nothing is waiting on you.",
  groups: "Nothing is waiting on your groups.",
  history: "Nothing has left your Inbox yet.",
};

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
          {item.why && <span className="pl-8 text-[11px] text-muted-foreground">{rowWhy(item)}</span>}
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
          <span className="flex min-w-0 items-center gap-2 pl-3.5 text-[11px] text-muted-foreground">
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
  if (item.why) return <span className="min-w-0 truncate">{rowWhy(item)}</span>;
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

/** A ready kick-off's one press, in its pane: *Start the kick-off* (AFK-1955). */
function ReadyPress({ item }: { item: LeanInboxItem }) {
  const router = useRouter();
  const nav = useAppStatus()?.nav;
  const [busy, setBusy] = useState(false);
  // A refusal reads under the press (AFK-11246).
  const { failure, saying } = usePressFailure();
  // Starting a kick-off is a Member's (AFK-1267), as the route's need says.
  const start = useWrite("POST", `/api/products/${encodeURIComponent(item.product?.id ?? "-")}/sittings`, item.product?.id);
  if (item.kind !== "demo" || !item.product || !start) return null;
  const productId = item.product.id;
  // The product manager's own page (AFK-832), by the slug the chrome's read
  // already carries; an archived product isn't in it, and its old link
  // redirects there.
  const slug = nav?.clients.flatMap((c) => c.products).find((p) => p.id === productId)?.slug;
  const stage = slug
    ? `${roleHref(slug, "product_manager")}?session=${SITTING_STAGE}`
    : `/products/${encodeURIComponent(productId)}?tab=${ROLE_TAB.product_manager}&session=${SITTING_STAGE}`;
  return (
    <>
      <Button
        size="sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          // The Kick-off card's own Start, then its stage (AFK-446, AFK-521).
          const res = await saying("Could not start the kick-off", start());
          // Starting… stands on success while the stage opens; a refusal lifts it for the line under the press.
          if (!res.ok) setBusy(false);
          else router.push(stage);
        }}
      >
        {busy ? "Starting…" : "Start the kick-off"}
      </Button>
      <PressRefusal line={failure} className="mt-1" />
    </>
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
  if (item.session && (item.kind === "question" || item.kind === "stuck")) {
    return <SessionItemPane item={item} session={item.session} left={left} onActed={onActed} back={back} />;
  }
  // A notice's is its own (AFK-7227): the change, the judge's line, the why, and Undo….
  if (item.notice && item.product) return <NoticePane item={item} onActed={onActed} back={back} />;
  // A proposal's pane is its own (AFK-1951): the design first, then its conversation.
  if (item.proposal && item.product) {
    return <ProposalPane item={item} readOnly={left || !!item.settled} onActed={onActed} back={back} />;
  }
  // What to place next's is its own too (AFK-1952): the run-out, the list, and the Roadmap as drawn.
  if (item.placeNext && item.product) {
    return <PlaceNextPane item={item} readOnly={left || !!item.settled} onActed={onActed} back={back} />;
  }
  // A changed journey's too (AFK-1862): its recording, what changed it, its steps, and Accept or Redirect at a step.
  if (item.journey && item.product) {
    return <JourneyPane item={item} readOnly={left || !!item.settled} onActed={onActed} back={back} />;
  }
  // A Do's ask to let a failed recording or still through (AFK-5870): what failed, the Do's words, and Let through or Redirect.
  if (item.letThrough && item.product) {
    return <LetThroughPane item={item} readOnly={left || !!item.settled} onActed={onActed} back={back} />;
  }
  // A todo's still too (AFK-1866): its Still line, the screenshot, Open the todo, and Accept or Redirect.
  if (item.still && item.product) {
    return <StillPane item={item} readOnly={left || !!item.settled} onActed={onActed} back={back} />;
  }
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
          <AskPane item={item} onActed={onActed} />
        ) : (
          <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">
            <PaneHead item={item} />
            {!left && item.amendment && <AmendmentBody item={item} onActed={onActed} />}
            {!left && item.amendment && (item.amendment.set ?? [item.amendment]).map((m) => <ApprovalLines key={m.id} gateKey={`amendment:${m.id}`} verb="acceptance" />)}
            {!left && item.held && <HeldBody item={item} onActed={onActed} />}
            {!left && item.guardrail && <RoleOffBody item={item} onActed={onActed} />}
            {!left && item.stuck && <StuckBody item={item} onActed={onActed} />}
            {!left && item.demo && <ReadyBody item={item} />}
            {item.byEye && <ByEyeBody item={item} live={!left && !item.settled} onActed={onActed} />}
            {!left && item.alert && !item.credential && <AlertBody item={item} />}
            {!left && item.limit && <LimitBody item={item} />}
            {!left && item.reset && <ResetBody item={item} />}
            {!left && item.credential && <CredentialBody item={item} />}
            {left && <p className="border-t border-border pt-3 text-sm text-muted-foreground">{LEFT_LINE}</p>}
            {item.settled && <SettledLine settled={item.settled} />}
            {item.unblocks.length > 0 && <Unblocks label="Unblocks" needs={item.unblocks} />}
            {item.behind > 0 && <BehindIt item={item} />}
          </article>
        )}
      </div>
    </div>
  );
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

/** The line under a session pane's title: when it asked, or how it stuck, or how it was settled. */
function sessionByline(item: LeanInboxItem, youId: string | null): string {
  if (item.settled) return `${settledLine(item.settled, youId)}.`;
  if (item.question) {
    // A stored command (AFK-890) is handed over rather than asked.
    const what =
      item.count === 1
        ? item.question.command
          ? "handed you a command to run"
          : item.question.card?.tool === DRAFTED_TODO_CARD
            ? "drafted a todo for you to file"
            : item.question.card
            ? "asked you to accept a change"
            : "asked you a question"
        : `asked you ${item.count} questions`;
    const asked = `${what} ${askedWhen(item.at)} · you weren't in the conversation`;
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
  onActed,
  back,
}: {
  item: LeanInboxItem;
  session: NonNullable<LeanInboxItem["session"]>;
  left: boolean;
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
        <p className="text-2xs text-muted-foreground">{left ? LEFT_LINE : <RefText text={sessionByline(item, you?.id ?? null)} />}</p>
        {item.why && !settled && !left && <WhyChip why={item.why} />}
        {item.stuck?.stopped && !settled && !left && <StoppedLine stopped={item.stuck.stopped} />}
        {item.stuck?.ahead && !settled && !left && <AheadLine ahead={item.stuck.ahead} />}
        {item.stuck && !settled && !left && <StuckActions item={item} onActed={onActed} />}
      </header>
      <div className="min-h-0 flex-1">
        <SessionPanel key={session.id} sessionId={session.id} readOnly={settled} onRevived={onActed} />
      </div>
    </div>
  );
}

/** A row's reason, with an approval's count where it needs more than one (AFK-1041): "Waiting on Production approvers · 1 of 2 approved". */
function rowWhy(item: LeanInboxItem): string {
  const gate = item.gate ?? item.held?.state;
  if (!gate || gate.needed <= 1 || !item.why) return item.why ?? "";
  return `${item.why} · ${gate.approvals.length} of ${gate.needed} approved`;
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
      {mine ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void withdraw()} disabled={busy !== null} focusableWhenDisabled>
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw"}
          </Button>
        </div>
      ) : declining ? (
        <div className="flex flex-col gap-2">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why not" rows={2} />
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void answer(false)} disabled={busy !== null || !note.trim()} focusableWhenDisabled>
              {busy === "decline" ? "Declining…" : "Decline"}
            </Button>
            <Button variant="ghost" onClick={() => setDeclining(false)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void answer(true)} disabled={busy !== null} focusableWhenDisabled>
            {busy === "approve" ? "Approving…" : "Approve"}
          </Button>
          <Button variant="outline" onClick={() => setDeclining(true)} disabled={busy !== null}>
            Decline…
          </Button>
        </div>
      )}
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
      {!mine && (
        <p className="text-xs text-muted-foreground">
          {yours ? `Your approval is recorded as ${you?.name}, Guardrail approver.` : "Only Guardrail approvers can approve it."}
        </p>
      )}
    </>
  );
}

/** A clock time today, else the day and time: "14:02", "Yesterday 09:10". */
function clockOf(iso: string): string {
  const day = inboxTime(iso);
  const clock = format(new Date(iso), "HH:mm");
  return day === clock ? clock : `${day} ${clock}`;
}

/**
 * A device check's set-up box (AFK-11897, design 1028bc4a's boards), as the
 * Inbox's read has the set-up: not set up, dashed, with its press; being set
 * up, in blue with none; ready, in green, with the note, Open and a quieter
 * Set it up again; or not set up after a press, in peach. A press refused
 * says why in the box.
 */
function SetUpBox(props: SetUpBoxProps) {
  const { setUp } = props;
  if (setUp?.state === "being_set_up") return <BeingSetUpBox environment={props.environment} at={setUp.at} />;
  if (setUp?.state === "ready") return <ReadyBox {...props} at={setUp.at} />;
  if (setUp?.state === "not_set_up") return <NotSetUpBox {...props} />;
  return <SetUpPress {...props} />;
}

interface SetUpBoxProps {
  setUp: ByEyeSetUpState | null;
  environment: string;
  environmentUrl: string | null;
  note: string | null;
  reachedAt: string | null;
  busy: string | null;
  refused: string | null;
  onSetUp: () => void;
}

/** Set it up again, quieter than the press it repeats. */
function SetUpAgain({ busy, onSetUp }: Pick<SetUpBoxProps, "busy" | "onSetUp">) {
  return (
    <Button variant="ghost" className="text-muted-foreground" onClick={onSetUp} disabled={busy !== null} focusableWhenDisabled>
      {busy === "set-up" ? "Setting it up…" : "Set it up again"}
    </Button>
  );
}

/** Being set up: blue, and no press. */
function BeingSetUpBox({ environment, at }: { environment: string; at: string }) {
  return (
    <div role="status" className="flex flex-col gap-0.5 rounded-lg border border-info/40 bg-info-soft px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-xs font-medium text-info">
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
        Being set up, asked {clockOf(at)}
      </p>
      <p className="text-xs text-muted-foreground">
        The UX manager is setting it up on {environment}. This item stops counting as waiting on you until it&rsquo;s ready, and you&rsquo;ll get a notification then.
      </p>
    </div>
  );
}

/** Ready to check: green, with the note or that it was redeployed since, Open and Set it up again. */
function ReadyBox({ environment, environmentUrl, note, reachedAt, at, busy, onSetUp }: SetUpBoxProps & { at: string }) {
  const said = reachedAt && reachedAt > at ? `${environment} was redeployed since, at ${clockOf(reachedAt)}, so what was set up may be gone.` : `Set up at ${clockOf(at)}${note ? `: ${note}` : "."}`;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success-soft px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex items-center gap-1.5 text-sm font-medium text-success">
          <CircleCheck aria-hidden className="size-4 shrink-0" />
          Ready to check
        </p>
        <p className="text-xs text-muted-foreground">{said}</p>
      </div>
      {environmentUrl && (
        <Button variant="outline" render={<a href={environmentUrl} target="_blank" rel="noreferrer" />} nativeButton={false}>
          Open {environment} <ExternalLink aria-hidden />
        </Button>
      )}
      <SetUpAgain busy={busy} onSetUp={onSetUp} />
    </div>
  );
}

/** Not set up after a press: peach, saying so, or why the press again was refused. */
function NotSetUpBox({ refused, busy, onSetUp }: SetUpBoxProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <p role={refused ? "alert" : undefined} className="min-w-0 flex-1 text-xs text-warning">{refused ?? NOT_SET_UP}</p>
      <SetUpAgain busy={busy} onSetUp={onSetUp} />
    </div>
  );
}

/** Not set up yet: dashed, with the press, or why it was refused. */
function SetUpPress({ environment, refused, busy, onSetUp }: SetUpBoxProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-xs font-medium">Not set up yet</p>
        <p role={refused ? "alert" : undefined} className={`text-xs ${refused ? "text-warning" : "text-muted-foreground"}`}>
          {refused ?? `The UX manager sets it up on ${environment} when you have what it needs to hand. It takes a minute or two, and this item stops counting as waiting on you until it's ready.`}
        </p>
      </div>
      <Button variant="outline" onClick={onSetUp} disabled={busy !== null} focusableWhenDisabled>
        {busy === "set-up" ? "Setting it up…" : `Set it up on ${environment}`}
      </Button>
    </div>
  );
}

/**
 * A device check (AFK-1953, design board *Inbox: a by-eye check*; renamed
 * and redrawn by AFK-11897, design 1028bc4a): where it looks, linked to the
 * address its delivery target records, the question, what to bring, the
 * set-up box, the steps with their links beside a picture of what you
 * should see, and what earlier answers found. The box is the UX manager's
 * set-up as the Inbox's read has it: not set up with its press, being set
 * up in blue with none, ready in green, or not set up in peach; a check
 * whose own steps set it up has none. It reads its detail as it opens; the
 * Inbox's read carries only its row. Accept marks it checked on a device;
 * Redirect… takes what you found to the UX manager. A settled one shows
 * the same, without the presses.
 */
function ByEyeBody({ item, live, onActed }: { item: LeanInboxItem; live: boolean; onActed: () => void }) {
  const { id, environment } = item.byEye!;
  const { data, failure } = useDetail<ByEyeItem>(`/api/by-eye/${encodeURIComponent(id)}`);
  const [redirecting, setRedirecting] = useState(false);
  const [words, setWords] = useState("");
  // The press whose write is out: it reads Setting it up…, Accepting… or Sending… until afk answers.
  const [busy, setBusy] = useState<"set-up" | "accept" | "redirect" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  // Why Set it up was refused, said in its box: the UX manager off, most likely (AFK-11897).
  const [refused, setRefused] = useState<string | null>(null);
  // Its presses are a Member's of its product, as the routes' needs say: anyone else reads the check.
  const writer = useWriter();
  const steers = writer("POST", `/api/by-eye/${encodeURIComponent(id)}/accept`, item.product?.id) !== null;
  if (!data) return <div className="border-t border-border pt-3"><Loading failure={failure} /></div>;
  const c = data.check;
  const place = data.environmentUrl ? (
    <a href={data.environmentUrl} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2"><NewTabWords>{environment}</NewTabWords></a>
  ) : (
    environment
  );

  async function press(what: "set-up" | "accept" | "redirect") {
    const send = writer("POST", `/api/by-eye/${encodeURIComponent(id)}/${what}`, item.product?.id);
    if (!send) return;
    setBusy(what);
    setSaid(null);
    setRefused(null);
    const res = await send<{ error?: string }>({
      body: what === "redirect" ? { words } : {},
    });
    if (!res.ok) {
      setBusy(null);
      return what === "set-up" ? setRefused(res.line) : setSaid(res.line);
    }
    // The word holds until the Inbox's read shows what the press did: the item set up, or gone.
    await onActed();
    setBusy(null);
  }

  return (
    <>
      <p className="-mt-2 text-2xs text-muted-foreground">
        On {place}
        {c.line && <> · <RefText text={c.line} /></>}
      </p>
      <div className="flex flex-col gap-3 border-t border-border pt-3 text-sm">
        <p className="font-medium"><RefText text={c.question} /></p>
        {c.bring.length > 0 && (
          <ul aria-label="What to bring" className="flex flex-wrap gap-1.5">
            {c.bring.map((b) => (
              <li key={b} className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">{b}</li>
            ))}
          </ul>
        )}
        {/* A check whose own steps set it up has no box (AFK-11897, board *A device check whose steps set it up*). */}
        {live && steers && c.setUp === "ux_manager" && (
          <SetUpBox
            setUp={item.byEye?.setUp ?? null}
            environment={environment}
            environmentUrl={data.environmentUrl}
            note={c.setUpNote}
            reachedAt={data.reachedAt}
            busy={busy}
            refused={refused}
            onSetUp={() => void press("set-up")}
          />
        )}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">What to do</p>
            <ol className="flex list-decimal flex-col gap-1 pl-5">
              {c.steps.map((step, i) => (
                <li key={i}><StepText text={step} /></li>
              ))}
            </ol>
          </div>
          {c.picture && (
            <div className="w-full max-w-60 shrink-0 overflow-hidden rounded-lg border border-border lg:w-60">
              <Markdown>{`![What you should see](${c.picture})`}</Markdown>
            </div>
          )}
        </div>
        {data.before.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">Before</p>
            <ul className="flex flex-col gap-1.5">
              {data.before.map((b) => (
                <li key={b.id} className="flex gap-3 text-xs">
                  <span className="w-14 shrink-0 font-mono text-muted-foreground">{b.settledAt ? format(new Date(b.settledAt), "d MMM") : ""}</span>
                  <span>
                    {b.outcome === "accepted" ? "Seen as built." : b.note ? `“${b.note}”` : "Redirected."}
                    <span className="text-muted-foreground">{b.outcome === "redirected" ? " Redirected" : ""}{b.surfaceRef ? <> · <RefText text={b.surfaceRef} /></> : null}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {live && steers && (redirecting ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <Textarea value={words} onChange={(e) => setWords(e.target.value)} placeholder="What you found" rows={3} aria-label="What you found" />
          {tooLongWords(words.length, NOTE_MAX) && <p className="text-xs text-destructive">{tooLongWords(words.length, NOTE_MAX)}</p>}
          <div className="flex gap-2">
            <Button onClick={() => void press("redirect")} disabled={busy !== null || !words.trim() || words.length > NOTE_MAX} focusableWhenDisabled>
              {busy === "redirect" ? "Sending…" : "Send to the UX manager"}
            </Button>
            <Button variant="ghost" onClick={() => setRedirecting(false)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button onClick={() => void press("accept")} disabled={busy !== null} focusableWhenDisabled>
            <Check aria-hidden /> {busy === "accept" ? "Accepting…" : "Accept"}
          </Button>
          <Button variant="outline" onClick={() => setRedirecting(true)} disabled={busy !== null}>
            <CornerDownRight aria-hidden /> Redirect…
          </Button>
          <p className="min-w-0 flex-1 text-xs text-muted-foreground max-lg:basis-full">Accept, and it's marked checked on a device. Redirect goes to the UX manager, which files what you found.</p>
        </div>
      ))}
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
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
  // Switching a role on is an Admin's of the product, as the route's need says.
  const send = useWrite("PATCH", `/api/products/${encodeURIComponent(g.productId)}/roles`, g.productId);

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
      {send && (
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

/** Why an open item is the reader's (AFK-1040), as an outlined chip: "For you · you own AFK-12". */
function WhyChip({ why }: { why: string }) {
  return <span className="w-fit rounded-full border border-primary/40 px-2 py-0.5 text-2xs text-primary">{why}</span>;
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
          : item.credential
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
        {item.why && !item.settled && <WhyChip why={item.why} />}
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
    return `${item.ref ? "the Do" : "this session"} ${STUCK_WORD[item.stuck.why]} · ${when}`;
  }
  if (item.demo) return `prepared ${when}`;
  // The pane's own first line names where it looks, linked (AFK-11897).
  if (item.byEye) return `put ${when}`;
  return when;
}

/** An ask opens I2's own pane (AFK-684): the same one Backlog and a ref chip open. */
function AskPane({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  return item.behind > 0 ? <AskPaneBehind item={item} onActed={onActed} /> : <AskDetail item={item} onActed={onActed} behind={[]} />;
}

/** An ask's pane with work behind it, which it reads as it opens. */
function AskPaneBehind({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  const { behind, failure } = useBehind(item);
  return <AskDetail item={item} onActed={onActed} behind={behind} behindFailure={failure} />;
}

/** The item carries only the ask's ref and title (AFK-2116): the pane reads the todo and its reading from `GET /api/todos/[id]` as it opens. */
function AskDetail({ item, onActed, behind, behindFailure = null }: { item: LeanInboxItem; onActed: () => void; behind: TodoNeed[] | null; behindFailure?: string | null }) {
  const actions = useTodoActions(onActed);
  return (
    <TodoDetail todo={{ ref: item.ref!, title: item.title }} actions={actions} behind={behind} behindFailure={behindFailure} />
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

/**
 * A pending Ops policy amendment: the edit word for word, its why, and
 * *Accept*, *Decline…* and *Change it…*, settled as the stage settles one.
 * The item carries only which amendment it is (AFK-2116), so the pane reads
 * the rest as it opens, and draws nothing of another one's while it does.
 */
function AmendmentBody({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  return <AmendmentRead product={item.product!} amendmentId={item.amendment!.id} onActed={onActed} />;
}

/**
 * An amendment read by its id and drawn as its Inbox pane draws it (AFK-3452):
 * the pane's own body, and a trust todo's page, so the two can't disagree.
 * The page leaves out the why, which is its body, and draws a settled one
 * with how it settled in place of the three buttons.
 */
export function AmendmentRead({
  product,
  amendmentId,
  onActed,
  why = true,
  settled,
  onPage = false,
}: {
  product: { id: string; name: string };
  amendmentId: string;
  onActed: () => void;
  why?: boolean;
  /** How it settled, where it no longer waits for an answer: no Accept is drawn. */
  settled?: string;
  /** Drawn on its trust todo's page (AFK-13045), which names the rest of its set first. */
  onPage?: boolean;
}) {
  const { data, failure } = useDetail<AmendmentDetail>(
    `/api/products/${encodeURIComponent(product.id)}/amendments/${encodeURIComponent(amendmentId)}`,
  );
  if (data?.id !== amendmentId) return <Loading failure={failure} name="This amendment" className="border-t border-border pt-3 text-sm text-muted-foreground" />;
  return (
    <>
      {/* A trust todo's page names the rest of its set (AFK-13045), true whether it waits or not. */}
      {onPage && <TogetherWith a={data} />}
      {/* The decision leads the body (AFK-13045); a settled one is drawn only where it named one. */}
      <DecisionLead decision={data.decision} settled={settled !== undefined} />
      {data.members ? (
        <AmendmentSetLoaded item={{ product }} a={data} onActed={onActed} why={why} settled={settled} />
      ) : (
        <AmendmentLoaded item={{ product }} a={data} onActed={onActed} why={why} settled={settled} />
      )}
    </>
  );
}

/**
 * The earlier decision an amendment carries (AFK-13045), under The
 * decision: the plan by its title, or a person's answer, each a link ending
 * in an arrow; or, where none is named, that Accept is the decision.
 */
function DecisionLead({ decision, settled }: { decision: AmendmentDecisionView | null | undefined; settled: boolean }) {
  // Not read, or a settled one that named none: nothing to lead with.
  if (decision === undefined) return null;
  if (settled && !decision) return null;
  const href = decision && "href" in decision ? decision.href : null;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The decision</h3>
      {href ? (
        <Link href={href} className="text-sm text-primary underline-offset-2 hover:underline">
          {decisionWords(decision)} →
        </Link>
      ) : (
        <p className="text-sm">{decisionWords(decision)}</p>
      )}
    </div>
  );
}

/**
 * The decision in words (AFK-13045): the plan by its title, a person's
 * answer by their first name and the question's header, one at a scope the
 * reader can't see by where it sits alone, or, where none is named, that
 * Accept is the decision.
 */
function decisionWords(decision: AmendmentDecisionView | null): string {
  if (decision === null) return "No plan or answer decided this before, so Accept is the decision.";
  const what = decision.kind === "plan" ? "A plan" : "An answer";
  if ("hidden" in decision) return `${what} ${decision.hidden === "client" ? "at the client" : "on another product"}`;
  return decision.kind === "plan" ? decision.title : `${decision.by}'s answer to ${decision.header}`;
}

/** "Together with AFK-12 and AFK-14" (AFK-13045): the rest of an amendment's set, by ref, on its trust todo's page; nothing where it has none. */
function TogetherWith({ a }: { a: AmendmentDetail }) {
  const others = (a.members ?? []).filter((m) => m.id !== a.id && m.trust);
  if (others.length === 0) return null;
  return (
    <p className="text-sm">
      Together with{" "}
      {others.map((m, i) => (
        <Fragment key={m.id}>
          {i > 0 && (i === others.length - 1 ? " and " : ", ")}
          <RefChip refId={m.trust!.ref} />
        </Fragment>
      ))}
    </p>
  );
}

/** What an amendment's Accept writes, by its document, as the pane's line under The change says it. */
interface AcceptContext {
  productName: string | undefined;
  objecting: string;
  objectingCount: number;
}

/** ", everywhere it appears" on an edit that replaces every occurrence. */
const everywhere = (a: AmendmentDetail) => (a.replaceAll ? ", everywhere it appears" : "");

const ACCEPT_WORDS: Record<AmendmentDetail["document"], (a: AmendmentDetail, c: AcceptContext) => string> = {
  security_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Security standard, and the Security lead judges by it from then on.`,
  tech_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Quality register, signed by you, and every Verify reads it from then on.`,
  delivery_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Balance standard, signed by you, and the delivery lead orders upkeep by it from then on.`,
  architect: (a, c) =>
    `Accept writes it into ${c.productName ?? "the product"}'s Architecture${(a.relationships?.length ?? 0) > 0 ? " and records the relationships below" : ""}, signed by you, and the weekly check reads it from then on.${c.objecting ? ` It overrules ${c.objecting}, who ${c.objectingCount === 1 ? "objects" : "object"}.` : ""}`,
  ops_manager: (a) => `Accept writes it word for word${everywhere(a)} into the Ops policy, signed by you, and sessions may act on it from then on.`,
};

/**
 * Amendments answered together (AFK-13045): each member under its
 * document's name, its ref and its own trust title, drawn as its own pane
 * would draw it but for the answers, then the set's line and one set of
 * answers, held to these members.
 */
function AmendmentSetLoaded({
  item,
  a,
  onActed,
  why,
  settled,
}: {
  item: Pick<LeanInboxItem, "product">;
  a: AmendmentDetail;
  onActed: () => void;
  why: boolean;
  settled?: string;
}) {
  const members = a.members!;
  const n = members.length;
  return (
    <>
      {members.map((m) => (
        <section key={m.id} aria-label={`${documentTitle(m)}, ${m.trust?.ref ?? "a change"}`} className="flex flex-col gap-3 border-t border-border pt-3">
          <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span>{documentTitle(m)}</span>
            {m.trust && <RefChip refId={m.trust.ref} />}
            {m.trust && <span className="font-normal text-muted-foreground">{m.trust.title}</span>}
          </h3>
          {m.rewrite && settled === undefined ? (
            <RewriteBody item={item} a={m} onActed={onActed} why={why || m.id !== a.id} answers={false} />
          ) : (
            <AmendmentLoaded item={item} a={m} onActed={onActed} why={why || m.id !== a.id} settled={settled} answers={false} />
          )}
        </section>
      ))}
      {settled !== undefined ? (
        <p className="text-xs text-muted-foreground">{settled}. It no longer waits for an answer.</p>
      ) : (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <p className="text-xs leading-normal text-muted-foreground">
            {n === 2
              ? "Accept writes both changes, or neither if a document has moved since they were drafted. Decline and Change it… answer both."
              : `Accept writes all ${n} changes, or none if a document has moved since they were drafted. Decline and Change it… answer all ${n}.`}
          </p>
          <AmendmentAnswers
            productId={item.product!.id}
            productName={item.product?.name}
            amendmentId={a.id}
            document={a.document}
            set={members.map((m) => m.id)}
            onActed={onActed}
          />
        </div>
      )}
    </>
  );
}

/** A member's document by name: its Working agreement on an unmanaged product (AFK-2654). */
function documentTitle(a: AmendmentDetail): string {
  return a.agreement ? WORKING_AGREEMENT_TITLE : (SIGNED_ROLE_DOCS[a.document] ?? "Document");
}

/**
 * An Architecture change's relationships in words (AFK-2428): each one it
 * records, changes or removes, what crosses and where it is defined, and
 * who is consulted on it. Where the provider has no architect, the
 * consumer's records it, and the line says so.
 */
function RelationshipWrites({ rows }: { rows: NonNullable<AmendmentDetail["relationships"]> }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Relationships</h3>
      <ul className="flex flex-col gap-2 text-sm" aria-label="The relationships it records">
        {rows.map(({ write: w, provider, consumer, current, providerHasArchitect }) => {
          const verb = w.action === "remove" ? "Removes" : current ? "Changes" : "Records";
          const crosses = w.action === "remove" ? (current?.crosses ?? "") : w.crosses;
          return (
            <li key={`${w.providerId}/${w.consumerId}/${w.kind}`} className="flex flex-col gap-0.5">
              <span>
                <span className="font-medium">{verb}</span> what {provider} gives {consumer} · <span className="text-info">{RELATIONSHIP_KIND_LABEL[w.kind]}</span>
              </span>
              {crosses && <span className={w.action === "remove" ? "text-muted-foreground line-through" : undefined}>{crosses}</span>}
              {w.action === "set" && current && current.crosses !== w.crosses && <span className="text-xs text-muted-foreground">Was: {current.crosses}</span>}
              {w.action === "set" && (w.contract || w.evidence.length > 0) && (
                <span className="text-xs text-muted-foreground">
                  {w.contract && <>Defined in <code className="font-mono">{w.contract}</code>. </>}
                  {w.evidence.length > 0 && <>Touched by <code className="font-mono">{w.evidence.join(", ")}</code>.</>}
                </span>
              )}
              {w.action === "set" && w.release !== undefined && (
                <span className="text-xs text-muted-foreground">
                  {w.release ? <>A release is {releaseRefWords(w.release, w.contract)}. {consumer} is on {w.pin ?? current?.pin?.release ?? "no release yet"}.</> : <>No release is watched.</>}
                </span>
              )}
              {w.action === "set" && <span className="text-xs text-muted-foreground">Consulted on it: {w.roles.map((r) => ROLE_LABEL[r]).join(", ")}.</span>}
              {!providerHasArchitect && <span className="text-xs text-warning">{provider} has no architect, so {consumer}'s architect records it.</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Who objects to a change, by product and role, in one phrase. */
function objectors(asks: readonly ConsultationAsk[]): string {
  const names = asks.filter((a) => a.verdict === "object").map((a) => `${a.productName}'s ${ROLE_LABEL[a.role]}`);
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Who was asked about a change's relationships before it reached you
 * (AFK-2429), role by role, as boards 3 and 5 draw it: an objection first,
 * then each that agrees, then each nobody could ask, and why.
 */
function WhoWasAsked({ asks }: { asks: readonly ConsultationAsk[] }) {
  const order = (a: ConsultationAsk) => (a.verdict === "object" ? 0 : a.state === "asked" ? 1 : 2);
  const rows = [...asks].sort((x, y) => order(x) - order(y));
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Who was asked</h3>
      <ul className="flex flex-col text-sm" aria-label="Who was asked">
        {rows.map((a) => {
          const Icon = a.verdict === "object" ? TriangleAlert : a.verdict === "agree" ? Check : Minus;
          const said =
            a.state === "off"
              ? `Not asked: ${a.productName} has no ${ROLE_LABEL[a.role].toLowerCase()} switched on.`
              : a.state === "unreachable"
                ? "Not asked: it could not be reached."
                : a.verdict === "object"
                  ? `Objects. ${a.words ?? ""}`
                  : `Agrees. ${a.words ?? ""}`;
          return (
            <li key={`${a.productId}/${a.role}`} className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2 gap-y-0.5 border-b border-border py-2 last:border-b-0 md:grid-cols-[20px_minmax(0,14rem)_minmax(0,1fr)]">
              <Icon
                aria-hidden
                className={`mt-0.5 size-4 ${a.verdict === "object" ? "text-warning" : a.verdict === "agree" ? "text-success" : "text-muted-foreground"}`}
              />
              <span className={a.state === "asked" ? "font-medium" : "text-muted-foreground"}>
                {a.productName} {ROLE_LABEL[a.role].toLowerCase()}
              </span>
              <span className={`col-start-2 md:col-start-3 ${a.verdict === "object" ? "text-warning" : a.state === "asked" ? "" : "text-muted-foreground"}`}>{said}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AmendmentLoaded({
  item,
  a,
  onActed,
  why = true,
  settled,
  answers = true,
}: {
  item: Pick<LeanInboxItem, "product">;
  a: AmendmentDetail;
  onActed: () => void;
  why?: boolean;
  settled?: string;
  /** Its own answers and settled line, left to its set where it is answered with others (AFK-13045). */
  answers?: boolean;
}) {
  // A first draft is its own pane (AFK-3547): the whole text, or an Architecture's views small.
  if (a.creates && settled === undefined) return <FirstDraftBody item={item} a={a} onActed={onActed} />;
  // A rewrite reads its new text whole (AFK-6983), never the whole old text in red.
  if (a.rewrite) return settled === undefined ? <RewriteBody item={item} a={a} onActed={onActed} why={why} /> : <RewriteSettled a={a} settled={settled} />;
  const objecting = objectors(a.consulted ?? []);
  const objectingCount = (a.consulted ?? []).filter((c) => c.verdict === "object").length;

  return (
    <>
      {objecting && (
        <p role="note" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            {objecting} {objectingCount === 1 ? "objects" : "object"} to this change. Who was asked says why; Accept overrules {objectingCount === 1 ? "it" : "them"}.
          </span>
        </p>
      )}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The change</h3>
        {a.agreementCard ? (
          // A Working agreement's change, its terms before and after (AFK-2654, board 2).
          <AgreementTerms card={a.agreementCard} fold={<TextDiff oldString={a.oldString} newString={a.newString} />} />
        ) : a.document === "architect" && a.views ? (
          <>
            <ArchitectureChange before={a.views.before} after={a.views.after} productName={item.product?.name} />
            <TextFold>
              <TextDiff oldString={a.oldString} newString={a.newString} />
            </TextFold>
          </>
        ) : a.document === "architect" && a.stale ? (
          // A change another Accept left stale says so in words (AFK-10265), as the proposal pane does, never as a bare diff.
          <>
            <p role="note" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                It can't be drawn: the Architecture has changed since the architect drew it, so it no longer applies. Change it… sends it back to be redrawn.
              </span>
            </p>
            <TextFold>
              <TextDiff oldString={a.oldString} newString={a.newString} />
            </TextFold>
          </>
        ) : a.document === "architect" ? (
          // A settled one whose views no longer draw keeps its text folded, never a bare diff (AFK-10265).
          <TextFold>
            <TextDiff oldString={a.oldString} newString={a.newString} />
          </TextFold>
        ) : (
          <TextDiff oldString={a.oldString} newString={a.newString} />
        )}
        {settled === undefined && !(a.document === "architect" && a.stale) && <p className="text-xs leading-normal text-muted-foreground">
          {a.agreementCard ? a.agreementCard.accept : ACCEPT_WORDS[a.document](a, { productName: item.product?.name, objecting, objectingCount })}
        </p>}
      </div>
      {(a.relationships?.length ?? 0) > 0 && <RelationshipWrites rows={a.relationships!} />}
      <AmendmentTool tool={a.tool} settled={settled !== undefined} />
      {(a.consulted?.length ?? 0) > 0 && <WhoWasAsked asks={a.consulted!} />}
      {(a.held?.length ?? 0) > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Waiting on it</h3>
          <ul className="flex flex-col gap-1 text-sm" aria-label="Held changes waiting on it">
            {a.held.map((h) => (
              <li key={h.ref + h.change}>
                <RefText text={`${h.ref}: ${h.change}`} />
              </li>
            ))}
          </ul>
          <p className="text-xs leading-normal text-muted-foreground">
            {a.held.length === 1 ? "This change needs" : "These changes need"} what the amendment would let the standard accept. Accept, and the Security lead
            judges {a.held.length === 1 ? "it" : "them"} again under it; Decline, and {a.held.length === 1 ? "it is" : "they are"} declined.
          </p>
        </div>
      )}
      {why && a.why.trim() && (
        <div className="text-sm">
          <Markdown>{a.why}</Markdown>
        </div>
      )}
      {!answers ? null : settled !== undefined ? (
        <p className="text-xs text-muted-foreground">{settled}. It no longer waits for an answer.</p>
      ) : (
        <AmendmentAnswers
          productId={item.product!.id}
          productName={item.product?.name}
          amendmentId={a.id}
          document={a.document}
          noAccept={a.document === "architect" && !!a.stale}
          onActed={onActed}
        />
      )}
    </>
  );
}


/**
 * A stuck session with none on record to show (a parked Do whose session
 * is gone): what it last said, then its actions.
 */
function StuckBody({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  const s = item.stuck!;
  // A session that ended holding a loose end shows the loose end (AFK-304).
  const quoted = s.finding?.text ?? s.lastSaid;
  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">
          {s.why === "holding" ? "The loose end it took over" : "What it last said"}
        </h3>
        {quoted ? (
          <blockquote className="rounded-md border border-border bg-background px-3 py-2.5 text-sm leading-normal">
            <Markdown>{quoted}</Markdown>
          </blockquote>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing in words.</p>
        )}
        {s.stopped ? (
          <StoppedLine stopped={s.stopped} />
        ) : (
          <p className="text-xs leading-normal text-muted-foreground">{s.parkedBy ? PARKED_BODY[s.parkedBy] : STUCK_AFTER[s.why]}</p>
        )}
        {s.ahead && <AheadLine ahead={s.ahead} />}
      </div>
      <StuckActions item={item} onActed={onActed} withOpen />
    </>
  );
}

/**
 * What a parked Do's park left ahead of main (AFK-7028): each branch tip
 * short, with the whole hash in its title, and long branch names wrapping
 * rather than pushing the pane past a phone's width.
 */
function AheadLine({ ahead }: { ahead: ParkedAhead }) {
  return (
    <p className="text-xs leading-normal [overflow-wrap:anywhere]">
      {aheadOnCardParts(ahead).map((p: CardPart, i) =>
        typeof p === "string" ? (
          <span key={i}>{p}</span>
        ) : (
          <span key={i} className="font-mono" title={p.head}>
            {p.head.slice(0, 7)}
          </span>
        ),
      )}
    </p>
  );
}

/**
 * A stuck session's *Revive* and *End it*: in its session pane's header,
 * and under its last words where there is no session to show. Revive starts
 * it again where it stopped, with a line saying it had stopped; End it ends
 * the session and, for a Do, takes its todo off Activity with no stop, so
 * it keeps its place (AFK-5675).
 */
function StuckActions({ item, onActed, withOpen = false }: { item: LeanInboxItem; onActed: () => unknown; withOpen?: boolean }) {
  const s = item.stuck!;
  const [busy, setBusy] = useState<"revive" | "end" | "let-go" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Revive and End it are a Member's (AFK-1267), as the routes' needs say: a Viewer gets Open session alone.
  const writer = useWriter();
  const at = item.product?.id;
  const sessionWrite = (route: string) => (s.sessionId ? writer("POST", `/api/sessions/${encodeURIComponent(s.sessionId)}/${route}`, at) : null);
  const steers = writer("DELETE", `/api/todos/${encodeURIComponent(item.ref ?? "-")}/activity`, at) !== null;
  const revivable = steers && s.sessionId !== null && (s.why === "parked" || s.why === "stalled" || s.why === "holding");
  const endable = steers && (s.live || s.todoId !== null);
  // A finding it holds can be let go of without waking it (AFK-304): filed
  // by hand, say, or no longer worth anything.
  const releasable = steers && s.why === "holding" && s.sessionId !== null;
  if (!revivable && !endable && !releasable && !withOpen) return null;
  const afterHint = releasable
    ? "Let it go clears it here without waking the session."
    : s.todoId
      ? s.placed
        ? "End it takes the todo off Activity, and the sweep starts it again where it stands in the order."
        : "End it takes the todo off Activity, open: nothing starts it until it is placed."
      : "End it ends the session.";

  async function letGo() {
    setBusy("let-go");
    setError(null);
    const send = sessionWrite("let-go");
    if (!send) return setBusy(null);
    const res = await send<{ error?: string }>({ body: {} });
    if (!res.ok) setError(res.line);
    await onActed();
    setBusy(null);
  }

  async function revive() {
    setBusy("revive");
    setError(null);
    const send = sessionWrite("message");
    if (!send) return setBusy(null);
    const res = await send<{ error?: string }>({
      body: { text: reviveLine(s) },
    });
    if (!res.ok) setError(res.line);
    await onActed();
    setBusy(null);
  }

  async function end() {
    setBusy("end");
    setError(null);
    const endSend = s.live ? sessionWrite("end") : null;
    if (endSend) await endSend({ body: {} });
    const off = item.ref ? writer("DELETE", `/api/todos/${encodeURIComponent(item.ref)}/activity?stop=false`, at) : null;
    if (s.todoId && off) {
      // With no stop (AFK-5675): the todo keeps its place, and the sweep starts it again.
      setError(failureOf(`Could not take ${item.ref} off Activity`, await off()));
    }
    await onActed();
    setBusy(null);
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {revivable && (
          <Button size={withOpen ? "default" : "sm"} onClick={revive} disabled={busy !== null}>
            {busy === "revive" ? "Reviving…" : "Revive"}
          </Button>
        )}
        {withOpen && s.href && (
          <Link href={s.href} className={`inline-flex h-8 items-center rounded-lg border border-border px-3 text-sm font-medium hover:bg-muted ${revivable ? "" : "border-primary"}`}>
            Open session
          </Link>
        )}
        {endable && (
          <Button size={withOpen ? "default" : "sm"} variant="outline" onClick={end} disabled={busy !== null}>
            {busy === "end" ? "Ending…" : "End it"}
          </Button>
        )}
        {releasable && (
          <Button size={withOpen ? "default" : "sm"} variant="outline" onClick={letGo} disabled={busy !== null}>
            {busy === "let-go" ? "Letting go…" : "Let it go"}
          </Button>
        )}
        {!withOpen && (
          <span className="text-2xs text-muted-foreground">
            {revivable ? "Revive starts it again where it stopped. " : ""}
            {afterHint}
          </span>
        )}
      </div>
      {withOpen && (
        <p className="text-xs leading-normal text-muted-foreground">
          {revivable ? "Revive starts it again where it stopped, with a line saying it had stopped. " : ""}
          {afterHint}
        </p>
      )}
      <PressRefusal line={error} />
    </>
  );
}

const STUCK_AFTER: Record<NonNullable<LeanInboxItem["stuck"]>["why"], string> = {
  parked: "Then the turn ended with nothing scheduled to bring it back.",
  stalled: "Then it stalled, and nothing will move it without you.",
  asking: "It is waiting on your answer in the conversation.",
  permission: "It is holding a permission prompt in the conversation.",
  talking: "You are talking to it.",
  holding: "It ended before asking you or filing it.",
};

/** What came before a parked Do, where afk parked it from its rest (AFK-892, AFK-2973). */
const PARKED_BODY: Record<ParkedWhy, string> = {
  stalled: "Then it stalled, and afk parked it after ten minutes to give the slot back.",
  asking: "Then it was still asking you after afk asked it, and afk parked it after ten minutes to give the slot back.",
  waiting: "Then it waited an hour on a background task, and afk parked it to give the slot back. The task ended with it.",
  refused: "Then the cell gateway refused the session's token and failed every call from the pod, so afk parked the session at once. Revive starts it in a fresh pod with a new token.",
};

/**
 * A parked Do whose newest session stopped on an error (AFK-6041): what
 * happened, why afk left it where the store shows it, and the error's own
 * words, in the pane's header or, with no session on record, its body.
 */
function StoppedLine({ stopped }: { stopped: ParkedError }) {
  return (
    <p className="text-xs leading-normal [overflow-wrap:anywhere]">
      {stoppedBody(stopped)} <span className="text-muted-foreground">The error:</span> “{stopped.message || "no message"}”
    </p>
  );
}

/** What a parked Do's error says happened (AFK-6041). */
function stoppedBody(e: ParkedError): string {
  if (!e.runner) return "It stopped on an error, and nothing will wake it.";
  if (e.again !== undefined) return `The runner died ${afterRevive(e.again)} after afk had revived the session, so afk didn't bring it back again.`;
  if (e.gaveUp) return "The runner died, and afk didn't bring the session back: no session could start in the 12 hours afk tries.";
  return "The runner died, and afk didn't bring the session back.";
}

/** How long after its revive a runner died again: seconds under a minute, else whole minutes. */
function afterRevive(seconds: number): string {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** What Revive sends a stuck session, by why it stuck. */
function reviveLine(s: NonNullable<LeanInboxItem["stuck"]>): string {
  // What its park left ahead of main (AFK-7028) comes after why it stopped.
  return `${stoppedLine(s)}${s.ahead ? aheadOnRevive(s.ahead) : ""}`;
}

function stoppedLine(s: NonNullable<LeanInboxItem["stuck"]>): string {
  if (s.why === "holding") {
    const from = s.finding?.todo ? ` from ${s.finding.todo}` : "";
    return `Revived from the Inbox: you ended holding the loose end you took over${from}, with nothing filed and no card raised. Settle it now: file it, decline it with your reason in your plan, or put it to the user if it is theirs to decide.`;
  }
  if (s.stopped) {
    const said = s.stopped.message ? ` ("${s.stopped.message}")` : "";
    return s.stopped.runner
      ? `Revived from the Inbox: your runner died mid-turn${said}, and afk didn't bring you back, so whatever you were running stopped partway. Check what you were doing when it died, and what that left, before you carry on.`
      : `Revived from the Inbox: you stopped on an error${said}. Check what you were doing when it stopped, and what that left, before you carry on.`;
  }
  if (s.parkedBy === "refused") {
    return "Revived from the Inbox: afk parked you when your cell gateway refused your token, and you now run in a fresh pod with a new one. Pick up where you stopped.";
  }
  if (s.parkedBy === "waiting") {
    return "Revived from the Inbox: afk parked you after you had waited an hour on a background task, and the task ended with you. Check whether what it waited on happened, and pick up where you stopped.";
  }
  return s.why === "stalled"
    ? "Revived from the Inbox: you had stalled. Pick up where you stopped."
    : "Revived from the Inbox: your last turn ended with nothing scheduled to bring you back, so nothing would have woken you. Pick up where you stopped.";
}

function ReadyBody({ item }: { item: LeanInboxItem }) {
  return (
    <>
      <p className="text-sm leading-normal">
        The product manager has prepared it. Start the kick-off to go through it together on the Product manager page.
      </p>
      <div>
        <ReadyPress item={item} />
      </div>
    </>
  );
}

/**
 * A platform alert's pane: what afk saw, and what to do about it (AFK-792).
 * A command or a path between backticks is set as code (AFK-10028).
 */
function AlertBody({ item }: { item: LeanInboxItem }) {
  return (
    <>
      {item.alert!.body.map((line) => (
        <p key={line} className="text-sm leading-normal">
          {line.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i} className="font-mono">{part}</code> : part))}
        </p>
      ))}
    </>
  );
}

/**
 * An account whose own credential holds its work (AFK-1983): what is wrong,
 * what waits, and its one press, to where a credential is pasted or checked.
 */
function CredentialBody({ item }: { item: LeanInboxItem }) {
  const c = item.credential!;
  // A tab on the release before AFK-8032 sends no noun: its provider's then.
  const credential = { provider: c.provider, noun: c.noun ?? credentialNoun(c.provider), signIn: c.signIn ?? false };
  const holder = c.holder?.name ?? "its holder";
  return (
    <>
      <p className="text-sm leading-normal">
        {c.why === "signedOut" ? (
          <>
            Identity Center ended {c.holder ? <>{c.holder.name}&rsquo;s</> : "the"} sign-in to {c.accountName}, so nothing on it can start. Clients&rsquo;
            work on it waits in place and starts by itself once {holder} signs in again in Settings &rsaquo; Model accounts.
          </>
        ) : c.why === "renewal" ? (
          <>
            afk couldn&rsquo;t renew {c.accountName}&rsquo;s sign-in, so nothing on it can start. Clients&rsquo; work on it waits in place and starts
            by itself at the next renewal that works, every ten minutes, or press Check on it in Settings &rsaquo; Model accounts.
          </>
        ) : (
          <>
            {c.why === "unreadable" ? (
              <>afk couldn&rsquo;t read {c.accountName}&rsquo;s {credentialName(credential)}, so nothing on it can start. </>
            ) : (
              <>
                {refuserOf(c.provider)} refused {c.accountName}&rsquo;s {credential.noun}, so nothing on it can start.{" "}
              </>
            )}
            Work for clients on this account pauses in place rather than failing todo by todo, and resumes by itself once the {credential.noun}{" "}
            works:{" "}
            {credential.signIn ? (
              <>{holder} signs in again in Settings.</>
            ) : (
              <>paste {c.why === "unreadable" ? "one" : "a fresh one"} in Settings, or press Check there if it&rsquo;s already fixed.</>
            )}
          </>
        )}
      </p>
      {c.detail && <p className="border-t border-border pt-2.5 text-xs text-muted-foreground">{c.detail}</p>}
      <div>
        <Link
          href={`/settings#${accountAnchor(c.accountId)}`}
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

/** Where a reset is pressed: the account's own usage settings on claude.ai, signed in as it (AFK-10638). */
const CLAUDE_USAGE = "https://claude.ai/settings/usage";

/**
 * A subscription's reset to use (AFK-10638), as `LimitBody` is drawn: a
 * paragraph saying why now and how, the work waiting where the guard holds
 * even counting resets, and the one press to Model accounts. afk never
 * presses a reset; its holder does, on claude.ai.
 */
function ResetBody({ item }: { item: LeanInboxItem }) {
  const reset = item.reset!;
  const name = reset.accountName;
  const back = reset.weekResetsAt ? format(new Date(reset.weekResetsAt), "HH:mm, EEE d MMM") : "its reset";
  const until = dayOfKey(reset.until);
  const claude = (
    <a href={CLAUDE_USAGE} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
      claude.ai
      <ExternalLink aria-hidden className="ml-0.5 inline size-[0.85em] align-[-0.1em]" />
    </a>
  );
  const how = (
    <>
      sign in to {claude} as {name}, open Settings &rsaquo; Usage, press Reset for free, then press it again to confirm
    </>
  );
  const inHand = until ? ` ${reset.held} in hand, usable until ${boardFormat(until, "EEE d MMM")}.` : "";
  return (
    <>
      <p className="text-sm leading-normal">
        {reset.when === "today" ? (
          <>
            {name}&rsquo;s reset can be used only today. Used now, it gives back {reset.percent}% of a week that would reset at {back}: {how}.
          </>
        ) : reset.holds ? (
          <>
            {name} has used the week, which resets at {back}. The other subscriptions&rsquo; room won&rsquo;t last until then at the last 3
            hours&rsquo; rate, so new work waits. A reset gives the week back now: {how}. afk sees it within 15 minutes and starts the work waiting.
            {inHand}
          </>
        ) : (
          <>
            {name} has used the week, which resets at {back}. At the last 3 hours&rsquo; rate, the other subscriptions&rsquo; room won&rsquo;t
            last until then. afk is counting this reset as room, so new work keeps starting; if it isn&rsquo;t used, sessions stop when the room runs
            out. To use it, {how}. afk sees it within 15 minutes.{inHand}
          </>
        )}
      </p>
      {reset.waiting.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <h3 className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">Waiting · {reset.waiting.length}</h3>
          <ul>
            {reset.waiting.map((t) => (
              <li key={t.ref} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                <RefChip refId={t.ref} />
                <Link href={t.href} className="truncate hover:underline">
                  {t.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <Link
          href="/settings#model-accounts"
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

/**
 * An account out of usage (AFK-1230): when it resets, the sessions waiting
 * on it, and its one press, to where an account is added or switched.
 */
function LimitBody({ item }: { item: LeanInboxItem }) {
  const limit = item.limit!;
  return (
    <>
      <p className="text-sm leading-normal">
        {limit.reason ? (
          <>
            Sessions on it stopped, and work waits for another account, or for {format(new Date(limit.until), "HH:mm, EEE d MMM")}, when afk tries the seat
            again.
          </>
        ) : limit.credits ? (
          <>
            {limit.accountName}&rsquo;s credits are used up until {format(new Date(limit.until), "HH:mm, EEE d MMM")}. Sessions on it stopped where they
            were, and resume by themselves when the month of credits resets. To carry on sooner, raise the seat&rsquo;s credits in Kiro and press
            Check on it in Settings &rsaquo; Model accounts, or send the work to another account.
          </>
        ) : (
          <>
            {limit.accountName}&rsquo;s usage window is used up. Sessions on it stopped where they were, and resume by themselves when the window
            resets at {format(new Date(limit.until), "HH:mm, EEE d MMM")}. To carry on sooner, add another model account or move the clients on it
            to one.
          </>
        )}
      </p>
      {limit.sessions.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <h3 className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">Waiting · {limit.sessions.length}</h3>
          <ul>
            {limit.sessions.map((s) => (
              <li key={s.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                {s.ref && <RefChip refId={s.ref} />}
                {s.href ? (
                  <Link href={s.href} className="truncate hover:underline">
                    {s.title}
                  </Link>
                ) : (
                  <span className="truncate">{s.title}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <Link
          href="/settings#model-accounts"
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

