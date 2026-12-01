"use client";

import { Plus } from "lucide-react";
import Link from "next/link";
import { CONNECTION_KINDS, type ProductKind } from "@/lib/connections/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CHOICE_INPUT, CheckMark } from "@/components/ChoiceMark";
import type { Sender } from "./useWrite";
import Loading from "./Loading";
import { CheckLine, KIND_LABEL, KindIcon } from "./ConnectionFields";
import { choiceLabel, placeExampleOf, placeLabelOf, wholePlace, type ConnectionChoice } from "./ConnectionsCard";

/** One row of *Where it lives*, as the page holds it. */
export interface WhereRow {
  /** The client's connection picked, or empty for none. */
  connectionId: string;
  place: string;
  public: boolean;
  /** What the row's check found: its line, and the place as the server tidied it. */
  checked: { line: string; place: string } | null;
  error: string | null;
  checking: boolean;
}

export function initialRows(): Record<ProductKind, WhereRow> {
  const row = (): WhereRow => ({ connectionId: "", place: "", public: false, checked: null, error: null, checking: false });
  return { code: row(), tracker: row(), wiki: row() };
}

/** Whether the rows can be added: the code checked, and every other row picked checked too. */
export function rowsReady(rows: Record<ProductKind, WhereRow>): boolean {
  return !!rows.code.checked && CONNECTION_KINDS.every((k) => !rows[k].connectionId || !!rows[k].checked);
}

/** The uses a product is added with: each checked row. */
export function rowsToAdd(rows: Record<ProductKind, WhereRow>, choices: ConnectionChoice[]) {
  return CONNECTION_KINDS.filter((k) => rows[k].checked && rows[k].connectionId).map((k) => ({
    connectionId: rows[k].connectionId,
    kind: k,
    place: wholePlace(
      choices.find((c) => c.id === rows[k].connectionId),
      rows[k].place,
    ),
    public: rows[k].public,
  }));
}

/** What the Select holds for *Add a connection…*, which opens the client's dialog in place of picking. */
const ADD = "__add";
const NONE = "__none";

/**
 * New product's *Where it lives* (AFK-2649, AFK-9810, `new-product.html`):
 * for the product's code, tracker and wiki, one of the client's connections
 * and the place inside it, each with a check that reads the place with the
 * connection's credential and stores nothing. The code's picker lists only
 * connections that read code, and the tracker's and wiki's may be left for
 * Settings. *Add a connection…* opens the client's dialog.
 */
export default function WhereItLives({
  rows,
  choices,
  onChange,
  check,
  onAdd,
  clientName,
  clientHref,
  failure,
}: {
  rows: Record<ProductKind, WhereRow>;
  /** The client's connections, or null until they are read. */
  choices: ConnectionChoice[] | null;
  onChange: (kind: ProductKind, row: WhereRow) => void;
  /** `POST /api/clients/<id>/connections/check`, with a `connectionId`. */
  check: Sender | null;
  /** *Add a connection…* for a row, where this person may add one. */
  onAdd: ((kind: ProductKind) => void) | null;
  clientName: string;
  clientHref: string;
  /** Why the client's connections couldn't be read, where they couldn't. */
  failure?: string | null;
}) {
  return (
    <section aria-labelledby="where-it-lives" className="flex flex-col rounded-lg border border-border bg-card p-4">
      <h2 id="where-it-lives" className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
        Where it lives
      </h2>
      {choices === null ? (
        <Loading className="mt-2" failure={failure ?? null} name={`${clientName}'s connections`} />
      ) : (
        <div className="mt-2 flex flex-col divide-y divide-border">
          {CONNECTION_KINDS.map((kind) => (
            <Row key={kind} kind={kind} row={rows[kind]} choices={choices} onChange={(row) => onChange(kind, row)} check={check} onAdd={onAdd} />
          ))}
        </div>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        Each picks one of {clientName}&rsquo;s connections.{" "}
        <Link href={clientHref} className="underline underline-offset-2 hover:text-foreground">
          {clientName}&rsquo;s Settings
        </Link>{" "}
        adds another.
      </p>
    </section>
  );
}

function Row({
  kind,
  row,
  choices,
  onChange,
  check,
  onAdd,
}: {
  kind: ProductKind;
  row: WhereRow;
  choices: ConnectionChoice[];
  onChange: (row: WhereRow) => void;
  check: Sender | null;
  onAdd: ((kind: ProductKind) => void) | null;
}) {
  const id = `where-${kind}`;
  const required = kind === "code";
  const fits = choices.filter((c) => c.kinds.includes(kind));
  const choice = fits.find((c) => c.id === row.connectionId);
  const items: Record<string, string> = {
    ...(required ? {} : { [NONE]: "Not now: Settings can add it later" }),
    ...Object.fromEntries(fits.map((c) => [c.id, choiceLabel(c)])),
    ...(onAdd ? { [ADD]: "Add a connection…" } : {}),
  };
  const set = (patch: Partial<WhereRow>) => onChange({ ...row, ...patch, checked: null, error: null });
  async function run() {
    if (!check || !choice) return;
    onChange({ ...row, checking: true, error: null, checked: null });
    const res = await check<{ line: string; place: string; error?: string }>({
      body: { connectionId: row.connectionId, kind, place: wholePlace(choice, row.place), public: row.public },
    });
    if (!res.ok) onChange({ ...row, checking: false, checked: null, error: res.line });
    else onChange({ ...row, checking: false, error: null, checked: { line: res.data.line, place: res.data.place } });
  }
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:gap-4" data-connection-row={kind}>
      <div className="flex w-24 shrink-0 items-start gap-2 sm:pt-2">
        <KindIcon kind={kind} />
        <span className="text-sm font-medium" id={`${id}-label`}>
          {KIND_LABEL[kind]}
        </span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <Select
          items={items}
          value={row.connectionId || NONE}
          onValueChange={(v) => {
            if (v === ADD) return onAdd?.(kind);
            set({ connectionId: v === NONE ? "" : (v as string) });
          }}
        >
          <SelectTrigger className="w-full" aria-labelledby={`${id}-label`}>
            {row.connectionId || !required ? <SelectValue /> : <span className="text-muted-foreground">Pick one of its connections</span>}
          </SelectTrigger>
          <SelectContent>
            {!required && <SelectItem value={NONE}>{items[NONE]}</SelectItem>}
            {fits.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {items[c.id]}
              </SelectItem>
            ))}
            {onAdd && (
              <>
                {(fits.length > 0 || !required) && <SelectSeparator />}
                <SelectItem value={ADD}>
                  <Plus aria-hidden />
                  Add a connection…
                </SelectItem>
              </>
            )}
          </SelectContent>
        </Select>
        {choice && (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:w-60" htmlFor={`${id}-place`}>
              {placeLabelOf(kind, choice.tool)}
              <Input id={`${id}-place`} value={row.place} className="font-mono" spellCheck={false} placeholder={placeExampleOf(kind, choice)} onChange={(e) => set({ place: e.target.value })} />
            </label>
            <div className="flex min-w-0 flex-1 flex-col gap-2 sm:pt-5">
              {row.checked ? (
                <CheckLine line={row.checked.line} />
              ) : (
                <>
                  <CheckLine error={row.error} />
                  <Button size="sm" variant="outline" className="self-start" onClick={run} disabled={!check || row.checking || !row.place.trim()}>
                    {row.checking ? "Checking…" : "Check"}
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
        {choice && kind === "tracker" && choice.tool !== "github" && choice.tool !== "github-issues" && (
          <label className="relative flex min-h-11 items-center gap-2 text-xs lg:min-h-8" htmlFor={`${id}-public`}>
            <input id={`${id}-public`} type="checkbox" className={CHOICE_INPUT} checked={row.public} onChange={(e) => set({ public: e.target.checked })} />
            <CheckMark />
            Anyone can read this tracker
          </label>
        )}
      </div>
    </div>
  );
}
