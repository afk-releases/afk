"use client";

import Link from "next/link";
import RefChip from "./RefChip";
import { isRef } from "@/lib/refs";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { Clock } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import type { IncidentCheck, StaleAsk, UpkeepOrderEntry } from "@/lib/domain/delivery-chains";
import Loading from "./Loading";
import { Card } from "./OverviewCard";

/** How many places in upkeep's order the card shows; the rest are Plan's upkeep row, unfolded (AFK-3593). */
const SHOWN = 4;

type Named = { ref: string; title: string };

export interface DeliveryLeadDay {
  standard: { id: string; acceptedAt: string } | null;
  draftedAt: string | null;
  order: { at: string; entries: (UpkeepOrderEntry & { title: string })[]; total: number } | null;
  checks: (IncidentCheck & Named)[];
  asks: {
    filer: string;
    filerSessionId: string | null;
    /** Its filer couldn't be woken (AFK-1349), so the Delivery lead judges its todos itself. */
    unwoken: boolean;
    todos: (StaleAsk & Named & { judged: boolean; dead: string | null })[];
  }[];
}

function useDay(productId: string) {
  return useDetail<DeliveryLeadDay>(`/api/products/${encodeURIComponent(productId)}/delivery-lead`);
}

/**
 * Above the Delivery lead's Sessions (AFK-1189): while it has no accepted
 * Balance standard, it says the role does nothing yet, and where its draft
 * waits on you, points to the card.
 */
export function DeliveryLeadNotice({ productId, productSlug }: { productId: string; productSlug: string }) {
  // Arrives with the read; Last day's line below stands for it while it is out (AFK-9051).
  const day = useDay(productId).data;
  if (!day || day.standard) return null;
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning-soft px-3.5 py-3 text-sm">
      <Clock className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
      <p className="flex-1">
        {day.draftedAt ? (
          <>
            <span className="font-medium">The balance standard is ready for you.</span> Until you accept it, the Delivery lead orders nothing and asks no one.
          </>
        ) : (
          <>
            <span className="font-medium">It drafts a balance standard first,</span> within a few minutes, and puts it in your Inbox as a First draft. Until you accept it, it orders nothing and asks no one.
          </>
        )}
      </p>
      {day.draftedAt && (
        <Link href={`/p/${encodeURIComponent(productSlug)}/inbox`} className="shrink-0 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground">
          Review in Inbox
        </Link>
      )}
    </div>
  );
}

/** How a filer's batch stands, in a word or three. */
function batchStatus(todos: StaleAsk[]): { text: string; className: string } {
  const open = todos.filter((t) => t.answer === null).length;
  if (open === todos.length) return { text: "Not answered yet", className: "text-warning" };
  if (open > 0) return { text: `${todos.length - open} of ${todos.length} answered`, className: "text-warning" };
  const all = (a: StaleAsk["answer"]) => todos.every((t) => t.answer === a);
  const both = todos.length === 1 ? "" : todos.length === 2 ? "Both " : "All ";
  if (all("applies")) return { text: `${both}${both ? "still apply" : "Still applies"}`, className: "text-success" };
  if (all("no_longer")) return { text: `${both}${both ? "closed" : "Closed"}`, className: "text-muted-foreground" };
  if (all("changed")) return { text: `${both}${both ? "changed" : "Changed"}`, className: "text-success" };
  return { text: "Answered", className: "text-success" };
}

/** A batch whose filer couldn't be woken (AFK-1349): the Delivery lead judges its todos, then has. */
function unwokenStatus(todos: StaleAsk[]): { text: string; className: string } {
  const open = todos.filter((t) => t.answer === null).length;
  if (open === 0) return { text: "Couldn't be woken · judged by the Delivery lead", className: "text-success" };
  if (open === todos.length) return { text: "Couldn't be woken · the Delivery lead judges it", className: "text-warning" };
  return { text: `Couldn't be woken · ${todos.length - open} of ${todos.length} judged`, className: "text-warning" };
}

const ANSWER_WORD: Record<NonNullable<StaleAsk["answer"]>, string> = {
  applies: "still applies",
  changed: "changed",
  no_longer: "closed",
};

/**
 * The Delivery lead's last day (AFK-1189): upkeep's order as it last wrote
 * it, each place with its reason; each incident it checked; and each filer
 * it asked about stale todos, one batch per filer, with how they answered.
 */
export function DeliveryLeadDayCard({ productId, productSlug }: { productId: string; productSlug: string }) {
  const { data: day, failure } = useDay(productId);
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!day) {
    return (
      <Card label="Last day">
        <Loading failure={failure} name="Last day" />
      </Card>
    );
  }
  const empty = !day.order && day.checks.length === 0 && day.asks.length === 0;
  return (
    <Card label="Last day">
      {empty ? (
        <p className="text-sm text-muted-foreground">
          {day.standard ? "Nothing in the last day." : "Nothing yet. The first day starts once you accept the balance standard."}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {day.order && (
            <section className="flex flex-col gap-1">
              <h3 className="flex justify-between text-xs font-medium">
                Upkeep&apos;s order
                <span className="font-normal text-muted-foreground">
                  {day.order.total} todo{day.order.total === 1 ? "" : "s"}
                  {day.order.entries.length > SHOWN ? ` · the first ${SHOWN}` : ""} · {formatDistanceToNowStrict(new Date(day.order.at), { addSuffix: true })}
                </span>
              </h3>
              <ol className="flex flex-col">
                {day.order.entries.slice(0, SHOWN).map((e, i) => (
                  <li key={e.todoId} className="grid grid-cols-[1.25rem_6rem_1fr] gap-x-2 py-1 text-sm">
                    <span className="pt-0.5 font-mono text-xs text-muted-foreground">{i + 1}</span>
                    <RefChip refId={e.ref} href={`/todos/${encodeURIComponent(e.ref)}`} className="self-start pt-0.5 text-xs" />
                    <span className="truncate">{e.title}</span>
                    <span className="col-start-3 text-xs text-muted-foreground">{e.why}</span>
                  </li>
                ))}
              </ol>
              {day.order.entries.length > SHOWN && (
                <Link
                  href={`/p/${encodeURIComponent(productSlug)}/plan?unfold=upkeep`}
                  className="flex w-fit items-center text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground max-lg:min-h-11 lg:min-h-6"
                >
                  The rest, on Plan
                </Link>
              )}
            </section>
          )}
          {day.checks.length > 0 && (
            <section className="flex flex-col gap-1">
              <h3 className="flex justify-between text-xs font-medium">
                Incidents
                <span className="font-normal text-muted-foreground">{day.checks.length} checked</span>
              </h3>
              <ul className="flex flex-col divide-y divide-border">
                {day.checks.map((c) => (
                  <li key={c.id} className="grid grid-cols-[1fr_auto] gap-3 py-1.5 text-sm">
                    <span>
                      <RefChip refId={c.ref} inline className="text-xs" /> {c.title}
                      <span className="block text-xs text-muted-foreground">{c.why}</span>
                    </span>
                    <span className={`whitespace-nowrap text-xs ${c.live ? "text-warning" : "text-muted-foreground"}`}>
                      {c.live ? "Still first" : "No longer live · asked the filer"}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {day.asks.length > 0 && (
            <section className="flex flex-col gap-1">
              <h3 className="flex justify-between text-xs font-medium">
                Asked whether todos still apply
                <span className="font-normal text-muted-foreground">
                  {day.asks.length} filer{day.asks.length === 1 ? "" : "s"} · {day.asks.reduce((n, a) => n + a.todos.length, 0)} todos
                </span>
              </h3>
              <ul className="flex flex-col divide-y divide-border">
                {day.asks.map((a) => {
                  const status = a.filerSessionId === null && a.todos.every((t) => t.answer === null)
                    ? { text: "In your Inbox", className: "text-muted-foreground" }
                    : a.unwoken
                      ? unwokenStatus(a.todos)
                      : batchStatus(a.todos);
                  return (
                    <li key={a.filerSessionId ?? "user"} className="grid grid-cols-[1fr_auto] gap-3 py-1.5 text-sm">
                      <span>
                        {a.filerSessionId === null ? "Put to you" : isRef(a.filer) ? <RefChip refId={a.filer} inline className="text-sm text-foreground" /> : a.filer}
                        <span className="block text-xs text-muted-foreground">
                          {a.todos.map((t) => `${t.ref}${t.answer ? ` ${ANSWER_WORD[t.answer]}` : ""}: ${t.answerLine ?? t.why}`).join(" · ")}
                        </span>
                      </span>
                      <span className={`whitespace-nowrap text-xs ${status.className}`}>{status.text}</span>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}
    </Card>
  );
}
