"use client";

import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Pause, TriangleAlert } from "lucide-react";
import type { HeldFlag, WorkingRead } from "@/lib/domain/chrome-status";
import { useDetail } from "@/lib/client-data";
import Loading, { ReadFailed } from "./Loading";
import LimitGauge from "./LimitGauge";
import RefChip from "./RefChip";
import { StatusBarVersion } from "./ReleaseControl";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { useSight } from "./SightProvider";
import { adminAll } from "@/lib/sight";
import { heldLabel, heldWords, workingLabel } from "./status-words";
import { queueWords } from "@/lib/hold-words";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * The desktop status bar: the app's ambient state along the bottom edge, in
 * VS Code's shape — global facts on the left, the things you act on for
 * yourself on the right.
 *
 * `lg` and up only. It exists because a product's dev server is running
 * whether or not you are on the page that shows it, and "what is up right
 * now?" was previously a question you answered by navigating. On a phone there
 * is no spare row for an answer nobody asked, and the tab bar already owns the
 * bottom edge.
 *
 * Every pill is a status that opens a menu of actions rather than a switch
 * that fires on contact — the idiom the product's run control set. A strip
 * this short is easy to brush past, and none of these levers is small.
 *
 * 32px at 12px type. VS Code's own bar is 22px at 12px — checked against the
 * shipped CSS of 1.134, including the modern-UI preview, which does not change
 * it. This one is taller on purpose: afk is read across a room more often than
 * an editor is, and the first cut at 24px/10px had type filling 42% of the bar
 * against VS Code's 55%, which is what made it read as squashed.
 */
export default function StatusBar() {
  const status = useAppStatus();
  const statusFailure = useStatusFailure();
  const held = status?.queue.held ?? [];

  const ownsAll = adminAll(useSight());

  return (
    <footer className="hidden lg:flex shrink-0 items-stretch gap-1 border-t border-border bg-card px-2 h-8 text-xs">
      {ownsAll && !status ? (
        // No Held pill until the status says nothing is held (AFK-8508).
        <Loading inline failure={statusFailure} name="afk's status" className="flex items-center px-2 text-xs" />
      ) : ownsAll ? (
        <>
          {(status?.working ?? 0) > 0 && <WorkingPill count={status!.working!} />}
          {held.length > 0 && <HeldPill flags={held} />}
        </>
      ) : (
        status?.liveHere !== undefined && <LiveHere count={status.liveHere} />
      )}
      {/* The Claude accounts' meters and the version are an Admin at All
          clients' (AFK-1039): they say nothing about anyone else's scopes. */}
      {ownsAll && (
        <div className="ml-auto flex items-stretch gap-1">
          <LimitGauge variant="bar" className="flex items-center" />
          <StatusBarVersion />
        </div>
      )}
    </footer>
  );
}

/**
 * The status bar's first cell for a person who isn't an Admin at All
 * clients (AFK-1039): how many sessions are live on the scopes they hold, in
 * place of the Working and Held pills, which are the whole AFK's.
 */
function LiveHere({ count }: { count: number }) {
  const status = useAppStatus();
  const products = (status?.nav.clients ?? []).flatMap((c) => c.products);
  const where = products.length === 1 ? products[0].name : "your products";
  return (
    <span className="flex items-center gap-2 px-2 text-muted-foreground" title={`Sessions live on ${where}`}>
      <span className={`size-2 shrink-0 rounded-full ${count > 0 ? "bg-success" : "bg-muted-foreground/50"}`} />
      <span className="truncate">
        {count} live on {where}
      </span>
    </span>
  );
}

/**
 * A status bar cell: a dot, a word, and a menu of what you can do about it.
 * Shared shape so the Working, Held and run pills cannot drift, and so there is one place
 * that knows a menu on the bottom edge opens upward.
 */
function Pill({
  dot,
  label,
  title,
  menuClassName = "w-64",
  labelClassName = "max-w-56",
  children,
}: {
  dot: string;
  label: string;
  title: string;
  menuClassName?: string;
  labelClassName?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            title={title}
            className="h-full gap-2 rounded px-2 text-muted-foreground lg:h-full data-popup-open:bg-primary-soft data-popup-open:text-foreground"
          />
        }
      >
        <span className={`size-2 shrink-0 rounded-full ${dot}`} />
        <span className={`truncate ${labelClassName}`}>{label}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className={menuClassName}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The Working pill (AFK-1274): how many sessions are working now, whatever
 * their job — Dos, roles, explorations and passes — leaving out the idle
 * ones and those waiting on a person, which are the Inbox's. Shown while
 * anything works, one pill on a hub too. Its menu is status alone: each
 * cell, its clients where it serves several with work, and each session,
 * every row opening its session, and each running landing holding a slot
 * as a row opening its card on Activity (AFK-2287). Read when it opens, so
 * the chrome's poll carries only the count (AFK-723).
 */
function WorkingPill({ count }: { count: number }) {
  return (
    <Pill dot="bg-primary" title="Sessions working now" label={workingLabel(count)} menuClassName="w-[26rem] p-1">
      <WorkingMenu />
    </Pill>
  );
}

function WorkingMenu() {
  const { data, failure } = useDetail<WorkingRead>("/api/status/working");
  if (!data) return <DropdownMenuInfo>{failure ? <ReadFailed inline failure={failure} name="What's working" /> : "Reading what's working…"}</DropdownMenuInfo>;
  if (data.cells.length === 0) return <DropdownMenuInfo>Nothing is working now.</DropdownMenuInfo>;
  return data.cells.map((cell, i) => (
    <Fragment key={cell.id}>
      {i > 0 && <DropdownMenuSeparator />}
      <div className="flex items-center gap-2 px-2 pt-1.5 pb-1">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{cell.name}</span>
        {cell.ceiling !== null ? (
          <span className="flex items-center gap-2 text-2xs text-muted-foreground">
            <Pips used={cell.doSlots} of={cell.ceiling} />
            {cell.doSlots} of {cell.ceiling} Do slots
          </span>
        ) : cell.queue ? (
          <span className="text-2xs text-muted-foreground">{queueWords(cell.queue)}</span>
        ) : (
          <span className="text-2xs text-muted-foreground">{doSessions(cell.doSlots)}</span>
        )}
      </div>
      {cell.clients.map((client) => (
        <Fragment key={client.id}>
          {/* A client heading only where the cell serves several with work. */}
          {cell.clients.length > 1 && (
            <div className="flex items-center gap-2 px-2 pt-1 pb-0.5 text-2xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">{client.name}</span>
              <span>
                {client.weight !== null && `weight ${client.weight} · `}
                {cell.ceiling !== null ? doSlots(client.doSessions) : doSessions(client.doSessions)}
              </span>
            </div>
          )}
          {client.sessions.map((row) => (
            <DropdownMenuItem
              key={row.id}
              render={row.href ? <Link href={row.href} /> : undefined}
              className="gap-2 text-xs"
              title={`${row.ref ? `${row.ref} · ` : ""}${row.title} · ${row.job}`}
            >
              {row.slot ? (
                <span className="size-2 shrink-0 rounded-[2px] bg-primary" aria-label="Holds a Do slot" />
              ) : (
                <span className="size-2 shrink-0 rounded-full border border-muted-foreground" aria-hidden />
              )}
              {row.ref && <RefChip refId={row.ref} />}
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
              <span className="shrink-0 text-2xs text-muted-foreground">{row.job}</span>
            </DropdownMenuItem>
          ))}
        </Fragment>
      ))}
    </Fragment>
  ));
}

const doSessions = (n: number) => `${n} Do ${n === 1 ? "session" : "sessions"}`;
/** A client's share of a local cell's slots, said as the cell's own figure is (AFK-2287). */
const doSlots = (n: number) => `${n} Do ${n === 1 ? "slot" : "slots"}`;

/** A local cell's slots: one square each, filled for a Do, a Verify or a landing holding it. */
function Pips({ used, of }: { used: number; of: number }) {
  // Over the ceiling, every slot is filled and the figure beside says by how much.
  const slots = Math.min(Math.max(of, used), 12);
  return (
    <span className="flex items-center gap-0.5" aria-hidden>
      {Array.from({ length: slots }, (_, i) => (
        <span key={i} className={`size-2 rounded-[2px] ${i < used ? "bg-primary" : "bg-muted"}`} />
      ))}
    </span>
  );
}

/**
 * The Held pill (AFK-1274): peach, and there only while something holds
 * work back — a cell paused or over its ceiling, the load hold, an account
 * at its limit, work no account its owner may use can carry, or nothing
 * working while work waits, or an incident the sweep passed over
 * (AFK-4027). One thing is named on the pill; several are counted. Its menu
 * says each in a sentence, with a link to where it is changed. A cell that
 * is only full is never here, unless it holds an incident.
 */
function HeldPill({ flags }: { flags: HeldFlag[] }) {
  const label = heldLabel(flags)!;
  return (
    <Pill dot="bg-warning" title="What is holding work back" label={label} labelClassName="max-w-80" menuClassName="w-[25rem] p-1">
      {flags.map((flag, i) => {
        const words = heldWords(flag);
        const Icon = flag.kind === "paused" ? Pause : TriangleAlert;
        return (
          <Fragment key={i}>
            {i > 0 && <DropdownMenuSeparator />}
            {/* A group the title names: a menu holds groups and items, not bare headings. */}
            <DropdownMenuGroup render={<section />} className="flex gap-2.5 px-2 py-2">
              <Icon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
              <div className="flex min-w-0 flex-col gap-1">
                <DropdownMenuLabel render={<h2 />} className="p-0 text-xs font-medium text-foreground">
                  {words.title}
                </DropdownMenuLabel>
                {words.body && <p className="text-xs leading-relaxed text-muted-foreground">{words.body}</p>}
                {words.links.map((link) => (
                  <DropdownMenuItem
                    key={link.href}
                    render={<Link href={link.href} />}
                    className="-mx-2 gap-1 self-start text-xs text-primary"
                  >
                    {link.label}
                    <ArrowRight className="size-3.5" aria-hidden />
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuGroup>
          </Fragment>
        );
      })}
    </Pill>
  );
}

