"use client";

import { useId } from "react";
import Link from "next/link";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { HolderCandidate, Team, TeamPerson, TeamRecordView } from "@/lib/domain/teams";
import { NOT_SIGNED_IN } from "@/lib/guest-words";
import { HOW_WORDS, type ConversationHow } from "@/lib/domain/requests";
import { format } from "date-fns/format";
import { momentNearWords } from "@/lib/moment-words";

/* ---------------------------------------------------------------------------
 * The pieces the Teams page and a team's record share (AFK-14294, drawn in
 * the team record design, 9901a8d7 version 5): a team's people as name and
 * role rows, the holder's picker, and the products a team runs, each a link
 * only for a reader who opens it.
 * ------------------------------------------------------------------------- */

/** What the copy says wherever a team's people are kept: name and role, and never a way to reach them. */
export const PEOPLE_NOTE = "Name and role only. afk never contacts them.";

/** A blank row, for the next person to be typed in. */
export const NEW_PERSON: TeamPerson = { name: "", role: "" };

/** A team's people as rows of a name and a role, each with ×, and Add someone. */
export function PeopleRows({ people, onChange }: { people: TeamPerson[]; onChange: (next: TeamPerson[]) => void }) {
  const set = (i: number, patch: Partial<TeamPerson>) => onChange(people.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <div className="flex flex-col gap-2">
      {people.map((p, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input aria-label={`Person ${i + 1}'s name`} placeholder="Name" value={p.name} onChange={(e) => set(i, { name: e.target.value })} />
          <Input aria-label={`Person ${i + 1}'s role`} placeholder="Role" value={p.role} onChange={(e) => set(i, { role: e.target.value })} />
          <Button variant="ghost" size="icon" aria-label={`Take ${p.name || `person ${i + 1}`} off`} onClick={() => onChange(people.filter((_, j) => j !== i))}>
            <X />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button variant="ghost" size="sm" onClick={() => onChange([...people, NEW_PERSON])}>
          <Plus />
          Add someone
        </Button>
        <span className="text-xs text-muted-foreground">{PEOPLE_NOTE}</span>
      </div>
    </div>
  );
}

/** The value the holder's picker gives nobody. */
export const NOBODY = "nobody";

/** The value the holder's picker gives someone not in afk yet (AFK-14304), whom an Admin names by name and email address. */
export const NOT_IN_AFK = "not-in-afk";

/** Who holds a team, picked from those who may: each with the role that lets them, or nobody yet, and, to an Admin, someone not in afk yet. */
export function HolderPicker({ candidates, value, onChange, pending = false }: { candidates: HolderCandidate[]; value: string; onChange: (id: string) => void; pending?: boolean }) {
  const items: Record<string, string> = { [NOBODY]: "Nobody yet" };
  for (const c of candidates) items[c.id] = `${c.name} · ${c.role}`;
  if (pending) items[NOT_IN_AFK] = "Someone not in afk yet…";
  return (
    <Select items={items} value={value} onValueChange={(v) => onChange(v as string)}>
      <SelectTrigger className="w-full" aria-label="Who holds it">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(items).map(([id, label]) => (
          <SelectItem key={id} value={id}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A link among muted words (AFK-14974): afk's commonest link, underlined at rest, its words brightening on hover. */
export const WORDS_LINK = "underline underline-offset-2 hover:text-foreground";

/** A link alone on its line, a product's name or a request's title: 44pt below `lg`, 24px from it, by a minimum size, never padding, since a title wraps (AFK-14739). */
export const TITLE_LINK = "inline-flex min-h-11 min-w-11 items-center hover:underline lg:min-h-6 lg:min-w-6";

/**
 * The products a team runs: each a link to its Overview, with its Working
 * agreement, for a reader whose role reaches it, and its name in plain
 * words for anyone else, since holding a team reaches none of its products.
 */
export function RunsList({ products, hidden = 0, withAgreement = false }: { products: Team["products"]; hidden?: number; withAgreement?: boolean }) {
  if (products.length === 0 && hidden === 0) return <span className="text-muted-foreground">None</span>;
  return (
    <ul className="flex flex-col gap-1.5">
      {products.map((p) => (
        <li key={p.id ?? `name:${p.name}`} className="flex flex-col items-start">
          {p.opens && p.slug !== null ? (
            <Link href={`/p/${encodeURIComponent(p.slug)}`} className={TITLE_LINK + " text-primary"}>
              {p.name}
            </Link>
          ) : (
            <span>{p.name}</span>
          )}
          {withAgreement && p.opens && (
            <span className="text-xs text-muted-foreground">
              {p.agreement ? (
                <>
                  <Link href={`/docs/${encodeURIComponent(p.agreement.docId)}`} className={WORDS_LINK}>
                    Working agreement
                  </Link>{" "}
                  {p.agreement.acceptedAt ? `accepted ${format(new Date(p.agreement.acceptedAt), "d MMM")}` : "not accepted yet"}
                </>
              ) : (
                "No Working agreement yet"
              )}
            </span>
          )}
        </li>
      ))}
      {hidden > 0 && <li className="text-muted-foreground">{hidden === 1 ? "A product you can't open" : `${hidden} products you can't open`}</li>}
    </ul>
  );
}

/**
 * A team's holder in words: their name, "(you)" beside it where the reader
 * holds it, that they hold no role here once every role of theirs under the
 * client has gone (AFK-14780), one named before their first sign-in
 * (AFK-14304), or that nobody holds it yet.
 */
export function holderWords(team: Pick<TeamRecordView, "holder" | "seats" | "holderHoldsNoRole">, holds = false): string {
  const pending = team.seats?.find((s) => s.asHolder);
  if (!team.holder) return pending ? `${pending.name} · Guest · ${NOT_SIGNED_IN}` : "Nobody yet";
  const name = holds ? `${team.holder.name} (you)` : team.holder.name;
  return team.holderHoldsNoRole ? `${name} · ${HOLDS_NO_ROLE}` : name;
}

/** A team's last conversation in words (AFK-14974): "Last conversation 4 Dec, weekly sync", by its title or how it was held, or none yet. */
export function lastConversationWords(last: { at: string; how: ConversationHow; title: string | null } | null): string {
  return last ? `Last conversation ${format(new Date(last.at), "d MMM")}, ${last.title ?? HOW_WORDS[last.how]}` : "No conversation yet";
}

/** Beside a holder who no longer holds any role under the team's client (AFK-14780). */
export const HOLDS_NO_ROLE = "holds no role here";

/** Someone not in afk yet, as an Admin names them (AFK-14304): their name and email address, which binds them once at their first sign-in. */
export function NotInAfkFields({ name, email, onName, onEmail }: { name: string; email: string; onName: (v: string) => void; onEmail: (v: string) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={`${id}-name`}>Their name</Label>
      <Input id={`${id}-name`} placeholder="Name" value={name} onChange={(e) => onName(e.target.value)} />
      <Label htmlFor={`${id}-email`}>Their email address</Label>
      <Input id={`${id}-email`} type="email" placeholder="name@example.com" value={email} onChange={(e) => onEmail(e.target.value)} />
      <p className="text-xs text-muted-foreground">
        They become a Guest at their first sign-in with this address, verified by your sign-in provider, and see only what is addressed to them. Unused, it lapses after 14 days.
      </p>
    </div>
  );
}

/** A team's people in a line: "Dev Patel, tech lead · Hannah Webb, product owner". */
export function peopleLine(people: TeamPerson[]): string {
  return people.map((p) => (p.role ? `${p.name}, ${p.role}` : p.name)).join(" · ");
}

/** A team's next conversation in afk's words, a day already past included, so it never reads as a bare time; or none yet. */
export function nextWords(at: string | null, now: Date = new Date()): string {
  return at ? momentNearWords(at, now) : "None yet";
}
