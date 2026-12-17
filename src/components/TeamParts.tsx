"use client";

import Link from "next/link";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { HolderCandidate, Team, TeamPerson } from "@/lib/domain/teams";
import { format } from "date-fns/format";
import { aheadWords } from "@/lib/moment-words";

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

/** Who holds a team, picked from those who may: each with the role that lets them, or nobody yet. */
export function HolderPicker({ candidates, value, onChange }: { candidates: HolderCandidate[]; value: string; onChange: (id: string) => void }) {
  const items: Record<string, string> = { [NOBODY]: "Nobody yet" };
  for (const c of candidates) items[c.id] = `${c.name} · ${c.role}`;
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
        <li key={p.id ?? `name:${p.name}`} className="flex flex-col">
          {p.opens && p.slug !== null ? (
            <Link href={`/p/${encodeURIComponent(p.slug)}`} className="text-primary hover:underline">
              {p.name}
            </Link>
          ) : (
            <span>{p.name}</span>
          )}
          {withAgreement && p.opens && (
            <span className="text-xs text-muted-foreground">
              {p.agreement ? (
                <>
                  <Link href={`/docs/${encodeURIComponent(p.agreement.docId)}`} className="text-primary hover:underline">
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

/** A team's holder in words: their name, "(you)" beside it where the reader holds it, or that nobody holds it yet. */
export function holderWords(team: Pick<Team, "holder">, holds = false): string {
  if (!team.holder) return "Nobody yet";
  return holds ? `${team.holder.name} (you)` : team.holder.name;
}

/** A team's people in a line: "Dev Patel, tech lead · Hannah Webb, product owner". */
export function peopleLine(people: TeamPerson[]): string {
  return people.map((p) => (p.role ? `${p.name}, ${p.role}` : p.name)).join(" · ");
}

/** A team's next conversation, ahead of now in afk's words, or none set. */
export function nextWords(at: string | null): string {
  return at ? aheadWords(at) : "None set";
}
