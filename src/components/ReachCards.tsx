"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import type { AfkReadGroup, ClientReach, GrantWidth, ReachGrant } from "@/lib/domain/clients";
import { useDetail } from "@/lib/client-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import Card from "./SettingsCard";
import Loading from "./Loading";
import RefChip from "./RefChip";
import { isRef } from "@/lib/refs";
import RefText from "./RefText";
import { useWrite, type Sender } from "./useWrite";
import { ScrollRegion } from "./ScrollRegion";
import { failureOf, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * A client's reach on its Settings (AFK-993, drawn as design 1023d962 v2):
 * whether it keeps its products apart, the grants it gave and received, and
 * afk's own reads of its work under the shared hub's terms. After Credentials.
 */
export default function ReachCards({ clientId, clientName }: { clientId: string; clientName: string }) {
  const base = `/api/clients/${encodeURIComponent(clientId)}`;
  const { data, refresh, failure } = useDetail<ClientReach>(`${base}/reach`);
  const [giving, setGiving] = useState(false);
  // A client's reach is its Admin's.
  const scope = { kind: "client", id: clientId } as const;
  const revokeGrant = useWrite("DELETE", `${base}/grants/grant`, scope);
  const giveGrant = useWrite("POST", `${base}/grants`, scope);
  // A write out locks its control and says so until afk answers (AFK-4644): the grant being revoked here, the switch in its card.
  const [revoking, setRevoking] = useState<string | null>(null);
  // A revoke's failure reads on the grant it named (AFK-11246).
  const [revokeFailed, setRevokeFailed] = useState<Record<string, string | null>>({});
  // Grants and Reads by afk are drawn on every visit, so their heads stand
  // while the read is out; Products' reach arrives with it, since only the
  // read says whether there are products to keep apart (AFK-9051).
  if (!data) {
    return (
      <>
        <Card id="grants" section="Grants" label="Grants">
          <Loading failure={failure} name="Grants" />
        </Card>
        <Card id="reads-by-afk" section="Reads by afk" label="Reads by afk">
          <Loading failure={failure} name="Reads by afk" />
        </Card>
      </>
    );
  }

  async function revoke(grant: ReachGrant) {
    if (!revokeGrant) return;
    setRevoking(grant.id);
    setRevokeFailed({});
    try {
      const res = await revokeGrant({ url: `${base}/grants/${encodeURIComponent(grant.id)}` });
      setRevokeFailed({ [grant.id]: failureOf("Could not revoke the grant", res) });
      await refresh();
    } finally {
      setRevoking(null);
    }
  }

  const count = data.given.length + data.received.length;
  return (
    <>
      {/* Only where there is more than one product to keep apart. */}
      {(data.productCount > 1 || data.productsApart) && <ProductsReach clientId={clientId} clientName={clientName} reach={data} refresh={refresh} />}

      <Card
        id="grants"
        section="Grants"
        label={count ? `Grants · ${count}` : "Grants"}
        action={
          data.products.length > 0 && (
            <Button variant="link" size="sm" className="text-xs" onClick={() => setGiving(true)}>
              + Give a grant
            </Button>
          )
        }
      >
        <p className="text-xs text-muted-foreground">
          What another client’s sessions may read of {clientName}’s work, and what {clientName}’s sessions may read
          of theirs. Each grant runs one way, and both clients see it. Only {clientName} gives or revokes a grant on
          its own work.
        </p>
        <h3 className="mt-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">Given</h3>
        <GrantRows
          grants={data.given}
          side="given"
          empty={`None. Other clients’ sessions read nothing of ${clientName}’s.`}
          onRevoke={revokeGrant ? revoke : undefined}
          revoking={revoking}
          failed={revokeFailed}
        />
        <h3 className="mt-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">Received</h3>
        <GrantRows
          grants={data.received}
          side="received"
          empty={`None. ${clientName}’s sessions read only ${clientName}’s products. Another client gives a grant on its own Settings page.`}
        />
      </Card>

      <Card id="reads-by-afk" section="Reads by afk" label={`Reads by afk${readsLabel(data.reads)}`}>
        <p className="text-xs text-muted-foreground">
          afk’s own sessions read across clients to improve afk, under{" "}
          {data.termsDocId ? (
            <Link href={`/docs/${encodeURIComponent(data.termsDocId)}`} className="underline underline-offset-2">
              the shared hub’s terms
            </Link>
          ) : (
            "the shared hub’s terms"
          )}
          . Every read of {clientName}’s work is listed here, and so is every edit to a todo or document afk filed. A
          history query can read the whole board, so each one is listed for every client.
        </p>
        {data.reads.length === 0 ? (
          <p className="text-xs text-muted-foreground">None yet.</p>
        ) : (
          <ul className="rounded-md border border-border bg-background">
            {data.reads.map((g) => (
              <ReadGroup key={`${g.sessionId}|${g.day}`} group={g} />
            ))}
          </ul>
        )}
      </Card>

      {giving && giveGrant && (
        <GiveGrantDialog
          clientName={clientName}
          reach={data}
          give={giveGrant}
          onClose={() => setGiving(false)}
          onGiven={async () => (await refresh(), setGiving(false))}
        />
      )}
    </>
  );
}

/**
 * Products' reach: the switch that keeps a client's products apart, its
 * Saving… beside it until the card's read after it lands, and a failed
 * press's line under its row (AFK-11246).
 */
function ProductsReach({ clientId, clientName, reach, refresh }: { clientId: string; clientName: string; reach: ClientReach; refresh: () => Promise<void> }) {
  // Settings' fieldset disables its native controls for a Member, but not
  // the switch, which is no form element: it reads the route's need (AFK-2034).
  const patch = useWrite("PATCH", `/api/clients/${encodeURIComponent(clientId)}`, { kind: "client", id: clientId });
  const [switching, setSwitching] = useState(false);
  // The switch is named by its own label, so its Saving… sits beside it, outside the name (AFK-10591).
  const apartId = useId();
  const { failure, saying } = usePressFailure();

  async function setApart(next: boolean) {
    if (!patch) return;
    setSwitching(true);
    try {
      await saying("Could not change products' reach", patch({ body: { productsApart: next } }));
      await refresh();
    } finally {
      setSwitching(false);
    }
  }

  return (
    <Card id="products-reach" label="Products’ reach">
      <div className="flex min-h-8 items-center gap-3 text-sm">
        <label htmlFor={apartId} className="flex min-h-8 flex-1 items-center">
          Keep {clientName}’s products apart
        </label>
        {switching && (
          <span role="status" className="text-xs text-muted-foreground">
            Saving…
          </span>
        )}
        {/* Read-only while its write is out, so it keeps focus and shows the stored value until afk answers (AFK-10591). */}
        <Switch id={apartId} checked={reach.productsApart} disabled={!patch} readOnly={switching} onCheckedChange={(next) => setApart(next === true)} />
      </div>
      <PressRefusal line={failure} />
      <p className="text-xs text-muted-foreground">
        While this is off, sessions on any of {clientName}’s {reach.productCount} products read and edit the
        others’ todos, documents, designs, history and code. Switch it on and each product’s sessions reach only
        their own product, unless a grant below opens one product to another. Filing a todo onto another
        product’s list stays open either way.
      </p>
    </Card>
  );
}

const WIDTH_LABEL: Record<GrantWidth, string> = {
  document: "A document",
  route: "A route to data",
  product: "A whole product",
};

/** What a grant opens, said from either side. */
function grantLine(g: ReachGrant, side: "given" | "received") {
  const of = side === "received" ? `${g.ownerClientName}’s ` : "";
  if (g.width === "document") {
    return (
      <>
        {g.readerProductName} reads {of}the document <em>{g.documentTitle ?? "a deleted document"}</em>
      </>
    );
  }
  if (g.width === "route") {
    return (
      <>
        {g.readerProductName} reads <span className="font-mono text-xs">{g.route}</span> from {g.productName}
      </>
    );
  }
  return (
    <>
      {g.readerProductName} {g.edit ? "reads and edits" : "reads"} {of}
      {g.productName}
    </>
  );
}

function GrantRows({
  grants,
  side,
  empty,
  onRevoke,
  revoking = null,
  failed = {},
}: {
  grants: ReachGrant[];
  side: "given" | "received";
  empty: string;
  onRevoke?: (g: ReachGrant) => void;
  /** The grant whose revoke is out, which reads Revoking… and locks. */
  revoking?: string | null;
  /** The last revoke's failure, by the grant it named, read on that grant's row (AFK-11246). */
  failed?: Record<string, string | null>;
}) {
  if (grants.length === 0) {
    return <p className="rounded-md border border-border bg-background px-3 py-2.5 text-xs text-muted-foreground">{empty}</p>;
  }
  return (
    <ul className="rounded-md border border-border bg-background">
      {grants.map((g) => (
        <li key={g.id} className="flex flex-wrap items-start gap-3 border-border px-3 py-2.5 [&+&]:border-t">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm">{grantLine(g, side)}</span>
            <span className="text-2xs text-muted-foreground">
              {side === "given" ? `${g.readerClientName} · given` : "Given"} by {g.givenBy} on{" "}
              {format(new Date(g.givenAt), "d MMM yyyy")}
            </span>
            <PressRefusal as="span" line={failed[g.id]} />
          </span>
          <span className="ml-auto flex items-center gap-2">
            <Badge variant="outline">{WIDTH_LABEL[g.width]}</Badge>
            {onRevoke && (
              <Button variant="outline" size="sm" disabled={revoking === g.id} focusableWhenDisabled onClick={() => onRevoke(g)}>
                {revoking === g.id ? "Revoking…" : "Revoke"}
              </Button>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The card's count: the last 7 days' lines, where there are any. */
function readsLabel(groups: AfkReadGroup[]): string {
  const weekAgo = Date.now() - 7 * 24 * 3600_000;
  const n = groups.flatMap((g) => g.items).filter((r) => new Date(r.at).getTime() >= weekAgo).length;
  return n ? ` · ${n} in the last 7 days` : "";
}

function counts(g: AfkReadGroup): string {
  const parts = [
    g.reads && `${g.reads} read${g.reads === 1 ? "" : "s"}`,
    g.queries && `${g.queries} history quer${g.queries === 1 ? "y" : "ies"}`,
    g.clones && `${g.clones} fetch${g.clones === 1 ? "" : "es"}`,
    g.edits && `${g.edits} edit${g.edits === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return parts.join(", ");
}

/** One afk session's day: its counts, opening to every line, newest first. */
function ReadGroup({ group }: { group: AfkReadGroup }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<number | null>(null);
  const day = new Date(`${group.day}T12:00:00`);
  return (
    <li className="border-border [&+&]:border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-baseline gap-3 px-3 py-2 text-left lg:min-h-10"
      >
        {isRef(group.sessionLabel) ? (
          <RefChip refId={group.sessionLabel} className="w-20 self-center" />
        ) : (
          <span className="w-20 shrink-0 font-mono text-2xs text-muted-foreground">{group.sessionLabel}</span>
        )}
        <span className="flex-1 text-xs">{counts(group)}</span>
        <span className="text-2xs text-muted-foreground">{isToday(day) ? "Today" : format(day, "d MMM")}</span>
      </button>
      {open && (
        <ul className="ml-[5.75rem] border-t border-border">
          {group.items.map((r) => (
            <li key={r.id} className="flex flex-col gap-1 px-3 py-1.5 [&+&]:border-t [&+&]:border-border">
              <span className="grid grid-cols-[3rem_minmax(0,1fr)] items-baseline gap-x-3 lg:flex">
                <span className="w-12 shrink-0 text-2xs text-muted-foreground tabular-nums">{format(new Date(r.at), "HH:mm")}</span>
                <span className="text-xs"><RefText text={r.what} /></span>
                {r.detail && (
                  <Button variant="link" size="sm" className="col-span-full h-auto min-h-11 justify-self-start p-0 text-xs lg:min-h-0" onClick={() => setQuery(query === r.id ? null : r.id)}>
                    {query === r.id ? "Hide query" : "Show query"}
                  </Button>
                )}
              </span>
              {query === r.id && r.detail && (
                <ScrollRegion as="pre" label="Query" className="overflow-x-auto whitespace-pre-wrap rounded border border-border bg-card p-2 font-mono text-2xs">{r.detail}</ScrollRegion>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** Give a grant on this client's work, at one of three widths. */
function GiveGrantDialog({
  clientName,
  reach,
  give: send,
  onClose,
  onGiven,
}: {
  clientName: string;
  reach: ClientReach;
  give: Sender;
  onClose: () => void;
  /** Resolves once the card has read the grant back, so Giving… stands until then. */
  onGiven: () => Promise<unknown>;
}) {
  // One reader, from the picker or typed as an id (AFK-3787): the picker lists
  // only the products the giver sees, and any other product's own Admin
  // hands its id over from its Settings. A slug meets the POST's refusal.
  const [reader, setReader] = useState<string | null>(null);
  const [typedId, setTypedId] = useState("");
  const [width, setWidth] = useState<GrantWidth>("document");
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [productId, setProductId] = useState<string | null>(reach.products.length === 1 ? reach.products[0].id : null);
  const [route, setRoute] = useState("");
  const [edit, setEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readers = Object.fromEntries(reach.readers.map((r) => [r.id, `${r.name} · ${r.clientName}`]));
  const documents = Object.fromEntries(reach.documents.map((d) => [d.id, `${d.title} · ${d.where}`]));
  const products = Object.fromEntries(reach.products.map((p) => [p.id, p.name]));
  const readerName = reach.readers.find((r) => r.id === reader);
  const ready =
    !!reader && (width === "document" ? !!documentId : !!productId && (width !== "route" || route.trim() !== ""));

  async function give() {
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string }>({
      body: { readerProductId: reader, width, documentId, productId, route, edit: width === "product" && edit },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    await onGiven();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Give a grant on {clientName}’s work</DialogTitle>
          <DialogDescription className="text-xs">Sessions on the reading product read what you give here, and nothing more.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium">Who reads</span>
          {reach.readers.length > 0 && (
            <Picker
              label="Who reads"
              items={readers}
              value={readerName ? reader : null}
              onPick={(id) => {
                setReader(id);
                setTypedId("");
              }}
              placeholder="A product"
            />
          )}
          <label className="flex flex-col gap-1.5 text-xs">
            {reach.readers.length > 0 ? "Another product’s id" : "The product’s id"}
            <Input
              value={typedId}
              onChange={(e) => {
                setTypedId(e.target.value);
                setReader(e.target.value.trim() || null);
              }}
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
            />
          </label>
          <p className="text-2xs text-muted-foreground">Its Admin finds the id on that product’s Settings.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium">What they read</span>
          <Picker label="What they read" items={WIDTH_LABEL} value={width} onPick={(w) => setWidth(w as GrantWidth)} placeholder="A width" />
          <p className="text-2xs text-muted-foreground">
            {width === "document" && `One document, and nothing else of ${clientName}’s.`}
            {width === "route" && "A named read from a product’s own tool, such as sales."}
            {width === "product" && "The product’s todos, documents, designs, history and code."}
          </p>
          {width === "document" ? (
            <Picker label="Which document" items={documents} value={documentId} onPick={setDocumentId} placeholder="A document" />
          ) : (
            <Picker label="Which product" items={products} value={productId} onPick={setProductId} placeholder="A product" />
          )}
          {width === "route" && (
            <Input aria-label="Route name" value={route} onChange={(e) => setRoute(e.target.value)} placeholder="The route’s name, e.g. sales" className="font-mono" />
          )}
          {width === "product" && (
            <label className="flex items-center gap-2.5 text-xs">
              <Checkbox checked={edit} onCheckedChange={(next) => setEdit(next === true)} />
              And edit todos and documents
            </label>
          )}
        </div>
        <p className="text-2xs text-muted-foreground">
          Given by you, now.{" "}
          {readerName
            ? `${readerName.clientName} sees it on its own Settings, and you can revoke it here at any time.`
            : "The reader’s client sees it on its own Settings, and you can revoke it here at any time."}
        </p>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={give} disabled={saving || !ready}>
            {saving ? "Giving…" : "Give grant"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Picker({
  label,
  items,
  value,
  onPick,
  placeholder,
}: {
  /** What the picker picks, for a screen reader: the visible heading above it isn't tied to it. */
  label: string;
  items: Record<string, string>;
  value: string | null;
  onPick: (value: string) => void;
  placeholder: string;
}) {
  return (
    <Select items={items} value={value} onValueChange={(v) => v && onPick(v as string)}>
      <SelectTrigger className="w-full" aria-label={label}>
        <SelectValue placeholder={placeholder} />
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
