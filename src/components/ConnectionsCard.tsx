"use client";

import { useState } from "react";
import Link from "next/link";
import { Ellipsis, Pencil, Unplug } from "lucide-react";
import type { Product } from "@/lib/domain/products";
import type { ConnectionView } from "@/lib/connections/connect";
import { CONNECTION_KINDS, type ConnectionKind, type ConnectionTool } from "@/lib/connections/types";
import { useDetail } from "@/lib/client-data";
import { mirrorWords } from "@/lib/mirror-words";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CHOICE_INPUT, CheckMark } from "@/components/ChoiceMark";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite, type Sender } from "./useWrite";
import { useSight } from "./SightProvider";
import { may } from "@/lib/sight";
import { CheckLine, KIND_LABEL, KindIcon, apartLine } from "./ConnectionFields";

/** One of the client's connections, as a product picks from them. */
export interface ConnectionChoice {
  id: string;
  name: string;
  signIn: string;
  tool: ConnectionTool;
  reach: string;
  kinds: ConnectionKind[];
  /** A git connection, which a managed product lands or imports through (AFK-9811). */
  lands?: boolean;
  identityLine: string;
  /** Where another of the client's connections has the same name, the words that tell this one apart (AFK-11556). */
  apart?: string | null;
  /** Where nothing else tells it apart, when it was made (AFK-11556). */
  apartAt?: string | null;
}

/** A choice as a picker lists it: its name, and how afk signs in there, or what tells it from another of that name (AFK-11556). */
export const choiceLabel = (c: ConnectionChoice) => `${c.name} · ${apartLine(c) ?? c.signIn}`;

type Read = { connections: ConnectionView[]; choices: ConnectionChoice[]; client: { id: string; name: string; slug: string } | null };

/** A use's act, as its row heads it: "Reads payments-api". */
const actOf = (c: ConnectionView) => `${c.act.charAt(0).toUpperCase()}${c.act.slice(1)}`;

/**
 * Settings › Connections on a product (AFK-2649, AFK-9810,
 * `product-managed.html`, `product-unmanaged.html`): what the product uses
 * of its client's connections, each naming the connection it goes through.
 * The client's Settings adds and changes the connections themselves. An
 * unmanaged product uses one for its code, tracker and wiki, with *+ Use a
 * connection*; a managed product lands or imports its repos through one of
 * the client's git connections (AFK-9811), and a use serving every product
 * of the client shows read-only, set at the client.
 */
export default function ConnectionsCard({ product, clientName, clientHref }: { product: Product; clientName: string; clientHref: string }) {
  const base = `/api/products/${encodeURIComponent(product.id)}/connections`;
  const { data, failure, refresh } = useDetail<Read>(base);
  const use = useWrite("POST", base, product.id);
  const [adding, setAdding] = useState(false);
  // Where a managed product publishes its artefacts is its client's Admin's to set (AFK-14487).
  const clientAdmin = may(useSight(), "admin", { kind: "client", id: product.clientId });
  const connections = data?.connections ?? null;
  const unmanaged = product.managed === false;
  const clientLink = (
    <Link href={clientHref} className="underline underline-offset-2 hover:text-foreground">
      {clientName}&rsquo;s Settings
    </Link>
  );
  return (
    <Card
      id="connections"
      section="Connections"
      label={connections?.length ? `Connections · ${connections.length}` : "Connections"}
      action={
        use && (
          <Button size="sm" variant="link" className="text-xs" onClick={() => setAdding(true)}>
            + Use a connection
          </Button>
        )
      }
    >
      <p className="text-xs text-muted-foreground">
        What {product.name} uses of {clientName}&rsquo;s connections{unmanaged ? ": its code, tracker and wiki" : ""}. {clientLink} adds and changes the
        connections themselves.
      </p>
      {connections === null ? (
        <Loading failure={failure} name="Connections" />
      ) : connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {product.name} uses none of {clientName}&rsquo;s connections yet.
        </p>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {connections.map((c) => (
            <UseRow key={c.id} product={product} connection={c} choices={data?.choices ?? []} clientName={clientName} clientHref={clientHref} clientAdmin={clientAdmin} onChanged={refresh} />
          ))}
        </div>
      )}
      {adding && use && !unmanaged && (
        <LandDialog
          product={product}
          clientName={clientName}
          choices={data?.choices ?? []}
          send={use}
          publishes={clientAdmin}
          onClose={() => setAdding(false)}
          onDone={() => refresh().then(() => setAdding(false))}
        />
      )}
      {adding && use && unmanaged && (
        <UseDialog
          product={product}
          clientName={clientName}
          choices={data?.choices ?? []}
          used={connections ?? []}
          send={use}
          onClose={() => setAdding(false)}
          onDone={() => refresh().then(() => setAdding(false))}
        />
      )}
    </Card>
  );
}

function UseRow({
  product,
  connection: c,
  choices,
  clientName,
  clientHref,
  clientAdmin,
  onChanged,
}: {
  product: Product;
  connection: ConnectionView;
  choices: ConnectionChoice[];
  clientName: string;
  clientHref: string;
  clientAdmin: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const url = `/api/products/${encodeURIComponent(product.id)}/connections/${encodeURIComponent(c.id)}`;
  const patch = useWrite("PATCH", url, product.id);
  const repoint = useWrite("POST", `/api/products/${encodeURIComponent(product.id)}/connections`, product.id);
  const removeSend = useWrite("DELETE", url, product.id);
  const presses = rowPresses(c, clientAdmin);
  const change = presses.change === "repoint" ? repoint : presses.change === "patch" ? patch : null;
  const remove = presses.remove ? removeSend : null;
  const [open, setOpen] = useState<"change" | "stop" | null>(null);
  const { label, text, shape } = rowWords(c);
  const done = () => onChanged().then(() => setOpen(null));
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:gap-4" data-connection={shape}>
      <div className="flex items-start justify-between gap-2 sm:w-28 sm:shrink-0">
        <span className="flex items-start gap-2">
          <KindIcon kind={c.kind} />
          <span className="text-sm font-medium">{label}</span>
        </span>
        <span className="sm:hidden">{(change || remove) && <Menu name={label} patch={!!change} remove={!!remove} onOpen={setOpen} />}</span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="min-w-0 break-words text-sm">{text}</span>
        {c.mirrors && c.mirrors.length > 0 && <Mirrors mirrors={c.mirrors} />}
        <span className="min-w-0 break-words text-xs text-muted-foreground">
          through {c.connectionName} · {c.signIn}
        </span>
        {c.everyProduct && (
          <span className="text-xs text-muted-foreground">
            Set for every product of {clientName}, in{" "}
            <Link href={clientHref} className="underline underline-offset-2 hover:text-foreground">
              {clientName}&rsquo;s Settings
            </Link>
          </span>
        )}
      </div>
      <span className="hidden sm:block">{(change || remove) && <Menu name={label} patch={!!change} remove={!!remove} onOpen={setOpen} />}</span>
      {open === "change" && change && <ChangeDialog product={product} connection={c} choices={choices} send={change} onClose={() => setOpen(null)} onDone={done} />}
      {open === "stop" && remove && <StopDialog product={product} connection={c} send={remove} onClose={() => setOpen(null)} onDone={done} />}
    </div>
  );
}

/**
 * Which of a use's presses its row offers: a land or import use's place is
 * changed by stopping it and using the connection again, and one serving
 * every product is the client's; a publish use names its connection alone,
 * so its Change where… picks another of the client's, and only the client's
 * Admin changes or stops it (AFK-14487).
 */
function rowPresses(c: ConnectionView, clientAdmin: boolean): { change: "patch" | "repoint" | null; remove: boolean } {
  if (c.purpose === "publish") return { change: clientAdmin ? "repoint" : null, remove: clientAdmin };
  const lands = c.purpose === "land" || c.purpose === "import";
  return { change: lands ? null : "patch", remove: !c.everyProduct };
}

/** A use's row as it reads: its label, its act, and its shape for the page's own tests. */
function rowWords(c: ConnectionView): { label: string; text: string; shape: string } {
  const named: Partial<Record<ConnectionView["purpose"], string>> = { land: "Lands on", import: "Imports", publish: "Publishes" };
  const label = named[c.purpose];
  if (!label) return { label: KIND_LABEL[c.kind], text: actOf(c), shape: c.kind };
  return { label, text: c.act.replace(/^(lands on|imports|publishes) /, ""), shape: c.purpose };
}

/** A use's *Change where…*: a publish use's picks another of the client's Confluence connections (AFK-14487), any other's its place. */
function ChangeDialog({ product, connection: c, choices, send, onClose, onDone }: { product: Product; connection: ConnectionView; choices: ConnectionChoice[]; send: Sender; onClose: () => void; onDone: () => Promise<unknown> }) {
  if (c.purpose === "publish") return <LandDialog product={product} clientName="" choices={choices} send={send} publishes changing={c} onClose={onClose} onDone={onDone} />;
  return <UseDialog product={product} clientName="" choices={choices} used={[]} send={send} changing={c} onClose={onClose} onDone={onDone} />;
}

function Menu({ name, patch, remove, onOpen }: { name: string; patch: boolean; remove: boolean; onOpen: (what: "change" | "stop") => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${name}`}
            aria-label={`More for ${name}`}
            data-usage="More for a use"
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {patch && (
          <DropdownMenuItem onClick={() => onOpen("change")}>
            <Pencil />
            Change where…
          </DropdownMenuItem>
        )}
        {remove && <DropdownMenuSeparator />}
        {remove && (
          <DropdownMenuItem variant="destructive" onClick={() => onOpen("stop")}>
            <Unplug />
            Stop using…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A code use's read-only mirrors on afk's remote (AFK-2651), each with how its last fetch went. */
function Mirrors({ mirrors }: { mirrors: NonNullable<ConnectionView["mirrors"]> }) {
  return (
    <ul className="flex flex-col gap-0.5 text-xs" aria-label="Mirrors on afk's remote">
      {mirrors.map((m) => {
        const { text, trouble } = mirrorWords(m);
        return (
          <li key={m.name} className={`min-w-0 wrap-anywhere ${trouble ? "text-destructive" : "text-muted-foreground"}`}>
            {text}
          </li>
        );
      })}
    </ul>
  );
}

/** What a place is called, by the kind and the connection's tool. */
export function placeLabelOf(kind: ConnectionKind, tool: ConnectionTool | undefined): string {
  if (kind === "code") return "Repos";
  if (kind === "tracker") return tool === "jira" ? "Project" : "Repo";
  return "Space";
}

/** What a place looks like, by the kind and the connection's reach. */
export function placeExampleOf(kind: ConnectionKind, choice: ConnectionChoice | undefined): string {
  if (!choice) return "";
  if (choice.tool === "jira" || choice.tool === "confluence") return "PAY";
  const owner = choice.reach.replace(/^https:\/\/github\.com\//, "");
  return choice.tool === "git" && !/^https:\/\/github\.com\//.test(choice.reach) ? "group/repo" : `${owner}/payments-api`;
}

/** A place as the route takes it: an Atlassian key with its connection's site in front. */
export function wholePlace(choice: ConnectionChoice | undefined, place: string): string {
  if (!choice || (choice.tool !== "jira" && choice.tool !== "confluence")) return place;
  const key = place.trim().replace(/^.*\//, "");
  return key ? `${choice.reach}/${key}` : "";
}

/**
 * *+ Use a connection*, and a use's *Change where…* (AFK-9810): what for,
 * which of the client's connections, and where inside it. Written only
 * after the server checks the place inside the connection's reach, outside
 * the fence, and read with its credential; a refusal stays on the dialog.
 */
function UseDialog({
  product,
  clientName,
  choices,
  used,
  send,
  changing,
  onClose,
  onDone,
}: {
  product: Product;
  clientName: string;
  choices: ConnectionChoice[];
  used: ConnectionView[];
  send: Sender;
  changing?: ConnectionView;
  onClose: () => void;
  /** A read of the connections, then the dialog's close: the press's word stands until it resolves. */
  onDone: () => Promise<unknown>;
}) {
  const free = CONNECTION_KINDS.filter((k) => !used.some((u) => u.kind === k));
  const [kind, setKind] = useState<ConnectionKind>(changing?.kind ?? free[0] ?? "code");
  const fits = choices.filter((c) => c.kinds.includes(kind));
  const [picked, setConnectionId] = useState<string>(changing?.connectionId ?? fits[0]?.id ?? "");
  // The client's connections may answer after the dialog opened: the first that fits stands until one is picked.
  const connectionId = changing ? picked : fits.some((c) => c.id === picked) ? picked : (fits[0]?.id ?? "");
  const choice = choices.find((c) => c.id === connectionId);
  const [place, setPlace] = useState(changing ? (changing.kind === "code" || changing.tool === "github-issues" ? changing.place : (changing.place.split("/")[1] ?? "")) : "");
  const [isPublic, setPublic] = useState(changing?.public ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pickKind = (k: ConnectionKind) => {
    setKind(k);
    setConnectionId(choices.find((c) => c.kinds.includes(k))?.id ?? "");
    setError(null);
  };
  async function save() {
    setBusy(true);
    setError(null);
    const body = changing ? { place: wholePlace(choice, place), public: isPublic } : { connectionId, kind, place: wholePlace(choice, place), public: isPublic };
    const res = await send<{ error?: string }>({ body });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    // Checking… stands until the connections are read back, and the dialog closes on them.
    await onDone();
  }
  const id = changing ? `use-${changing.id}` : "use-new";
  const items = Object.fromEntries(fits.map((c) => [c.id, choiceLabel(c)]));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{changing ? `Change where ${product.name}'s ${KIND_LABEL[changing.kind].toLowerCase()} is` : `Use a connection for ${product.name}`}</DialogTitle>
          <DialogDescription className="text-xs">
            {changing ? `Through ${changing.connectionName}.` : `Pick one of ${clientName}'s connections and where inside it. afk checks it reaches there before it saves.`}
          </DialogDescription>
        </DialogHeader>
        {!changing && (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">What for</span>
            <Segmented label="What for" options={CONNECTION_KINDS.map((k) => [k, KIND_LABEL[k]] as const)} value={kind} onChange={pickKind} />
          </div>
        )}
        {!changing &&
          (fits.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              None of {clientName}&rsquo;s connections can be a {kind === "code" ? "code host" : kind}. The client&rsquo;s Settings adds one.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <span id={`${id}-connection`} className="text-xs text-muted-foreground">
                Connection
              </span>
              <Select items={items} value={connectionId} onValueChange={(v) => (setConnectionId(v as string), setError(null))}>
                <SelectTrigger className="w-full" aria-labelledby={`${id}-connection`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {fits.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {items[c.id]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        <label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-place`}>
          {placeLabelOf(kind, choice?.tool ?? changing?.tool)}
          <Input id={`${id}-place`} value={place} className="font-mono" spellCheck={false} placeholder={placeExampleOf(kind, choice)} onChange={(e) => (setPlace(e.target.value), setError(null))} />
        </label>
        {kind === "tracker" && choice && choice.tool !== "github" && choice.tool !== "github-issues" && (
          <label className="relative flex min-h-11 items-center gap-2 text-xs lg:min-h-8" htmlFor={`${id}-public`}>
            <input id={`${id}-public`} type="checkbox" className={CHOICE_INPUT} checked={isPublic} onChange={(e) => setPublic(e.target.checked)} />
            <CheckMark />
            Anyone can read this tracker
          </label>
        )}
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !place.trim() || (!changing && !connectionId)} focusableWhenDisabled>
            {busy ? "Checking…" : changing ? "Check and save" : "Check and use"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StopDialog({ product, connection: c, send, onClose, onDone }: { product: Product; connection: ConnectionView; send: Sender; onClose: () => void; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go() {
    setBusy(true);
    const res = await send<{ error?: string }>();
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    // Stopping… stands until the connections are read back, and the dialog closes on them.
    await onDone();
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            Stop using {c.connectionName} for {product.name}&rsquo;s{" "}
            {c.purpose === "land" ? "landings" : c.purpose === "import" ? "imports" : c.purpose === "publish" ? "artefacts" : KIND_LABEL[c.kind].toLowerCase()}?
          </DialogTitle>
          <DialogDescription className="text-xs">
            {c.purpose === "land"
              ? `afk stops pushing ${c.act.replace(/^lands on /, "")} through it, or opening pull requests there, and each repo lands by its own remote again. The connection stays the client’s.`
              : c.purpose === "publish"
                ? `Nobody can publish ${product.name}’s artefacts until a connection is used again. The pages afk published stay in Confluence, and the connection stays the client’s.`
                : `afk stops reaching ${c.place} for ${product.name}. The connection stays the client’s.`}
          </DialogDescription>
        </DialogHeader>
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Keep it
          </Button>
          <Button variant="destructive" onClick={go} disabled={busy} focusableWhenDisabled>
            {busy ? "Stopping…" : "Stop using"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A remote's host, as the dialog matches a repo to a connection: lower-cased, without user, port or path. */
function remoteHost(url: string | null): string | null {
  if (!url) return null;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(url.trim());
  if (scp && !/^[a-z+]+:\/\//i.test(url.trim())) return scp[1].toLowerCase();
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** What a managed product uses a connection for: landing, importing, or publishing its artefacts (AFK-14487). */
type ManagedPurpose = "land" | "import" | "publish";

/** What each purpose picks: a git connection and repos to land or import, a Confluence connection alone to publish. */
const PICKS: Record<ManagedPurpose, { fits: (c: ConnectionChoice) => boolean; repos: boolean; lead: (client: string) => string }> = {
  land: { fits: (c) => !!c.lands, repos: true, lead: (client) => `Pick one of ${client}’s git connections and the repos it reaches. afk checks each before it saves.` },
  import: { fits: (c) => !!c.lands, repos: true, lead: (client) => `Pick one of ${client}’s git connections and the repos it reaches. afk checks each before it saves.` },
  publish: { fits: (c) => c.tool === "confluence", repos: false, lead: (client) => `Pick one of ${client}’s Confluence connections. afk checks it before it saves.` },
};

const PURPOSE_WORDS: Record<ManagedPurpose, string> = {
  land: "afk clones each repo through it, and pushes main there after every landing, or a repo's push branch where it has one, or opens a pull request where the repo lands through them, fast-forward only.",
  import: "afk clones each repo through it when the repo is added, and the repo lands by its own remote.",
  publish: "An Admin of the product publishes each artefact through it, as a page at the place the artefact names on this Confluence site. Only an Admin of the client sets it.",
};

/**
 * *+ Use a connection* on a managed product (AFK-9811,
 * `product-managed.html`): one of the client's git connections, to land
 * some of the product's repos, pushing main there after each landing, or
 * only to import them. The repos offered are those whose remotes are on the
 * connection's host. The server checks each one before it saves. For an
 * Admin of the client it also offers *Publishes artefacts* (AFK-14487): one
 * of the client's Confluence connections, named alone, which a publish
 * use's *Change where…* opens on too.
 */
function LandDialog({
  product,
  clientName,
  choices,
  send,
  publishes,
  changing,
  onClose,
  onDone,
}: {
  product: Product;
  clientName: string;
  choices: ConnectionChoice[];
  send: Sender;
  publishes: boolean;
  changing?: ConnectionView;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const [purpose, setPurpose] = useState<ManagedPurpose>(changing ? "publish" : "land");
  const picks = PICKS[purpose];
  const [picked, setPicked] = useState<string>(changing?.connectionId ?? "");
  const [repos, setRepos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { fits, connectionId, host, chosen } = pickOf(product, choices, purpose, { picked, repos });
  async function save() {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>({ body: { connectionId, purpose, ...(picks.repos ? { repos: chosen } : {}) } });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    // Checking… stands until the connections are read back, and the dialog closes on them.
    await onDone();
  }
  const client = clientName || "the client";
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{changing ? `Change which connection ${product.name} publishes artefacts through` : `Use a connection for ${product.name}`}</DialogTitle>
          <DialogDescription className="text-xs">
            {picks.lead(client)}
          </DialogDescription>
        </DialogHeader>
        <PurposeField purpose={purpose} publishes={publishes} fixed={!!changing} onPick={(v) => (setPurpose(v), setPicked(""), setRepos([]), setError(null))} />
        <ConnectionField fits={fits} connectionId={connectionId} purpose={purpose} client={client} onPick={(v) => (setPicked(v), setRepos([]), setError(null))} />
        {host !== null && <ReposField product={product} host={host} chosen={chosen} onChange={(next) => (setRepos(next), setError(null))} />}
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !connectionId || (picks.repos && chosen.length === 0)} focusableWhenDisabled>
            {busy ? "Checking…" : "Check and use"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the dialog has picked: the connections that fit, the one picked or the first, its host where repos are picked, and the repos picked on it. */
function pickOf(product: Product, choices: ConnectionChoice[], purpose: ManagedPurpose, { picked, repos }: { picked: string; repos: string[] }) {
  const picks = PICKS[purpose];
  const fits = choices.filter(picks.fits);
  const choice = fits.find((c) => c.id === picked) ?? fits[0];
  const host = choice && picks.repos ? remoteHost(choice.reach) : null;
  const onHost = new Set(product.repos.filter((o) => remoteHost(o.remoteUrl) === host).map((o) => o.name));
  return { fits, connectionId: choice?.id ?? "", host, chosen: repos.filter((r) => onHost.has(r)) };
}

/** What for: *Lands on*, *Imports*, and for an Admin of the client *Publishes artefacts* (AFK-14487), with what each does; none to pick where the dialog changes a publish use. */
function PurposeField({ purpose, publishes, fixed, onPick }: { purpose: ManagedPurpose; publishes: boolean; fixed: boolean; onPick: (purpose: ManagedPurpose) => void }) {
  const purposes: [ManagedPurpose, string][] = [
    ["land", "Lands on"],
    ["import", "Imports"],
    ...(publishes ? [["publish", "Publishes artefacts"] as [ManagedPurpose, string]] : []),
  ];
  return (
    <div className="flex flex-col gap-1">
      {!fixed && (
        <>
          <span className="text-xs text-muted-foreground">What for</span>
          <Segmented label="What for" options={purposes} value={purpose} onChange={onPick} />
        </>
      )}
      <span className="text-xs text-muted-foreground">{PURPOSE_WORDS[purpose]}</span>
    </div>
  );
}

/** One of the client's connections that fits the purpose: a git one to land or import, a Confluence one to publish. */
function ConnectionField({ fits, connectionId, purpose, client, onPick }: { fits: ConnectionChoice[]; connectionId: string; purpose: ManagedPurpose; client: string; onPick: (id: string) => void }) {
  if (fits.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {purpose === "publish"
          ? `None of ${client}’s connections is a Confluence connection. The client’s Settings adds one.`
          : `None of ${client}’s connections is a token or a deploy key on a git host. The client’s Settings adds one.`}
      </p>
    );
  }
  const items = Object.fromEntries(fits.map((c) => [c.id, choiceLabel(c)]));
  return (
    <div className="flex flex-col gap-1">
      <span id="land-connection" className="text-xs text-muted-foreground">
        Connection
      </span>
      <Select items={items} value={connectionId} onValueChange={(v) => onPick(v as string)}>
        <SelectTrigger className="w-full" aria-labelledby="land-connection">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {fits.map((c) => (
            <SelectItem key={c.id} value={c.id}>
              {items[c.id]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The product's repos whose remotes are on the connection's host, to land or import. */
function ReposField({ product, host, chosen, onChange }: { product: Product; host: string; chosen: string[]; onChange: (repos: string[]) => void }) {
  const onHost = product.repos.filter((r) => remoteHost(r.remoteUrl) === host);
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-xs text-muted-foreground">Repos</legend>
      {onHost.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          None of {product.name}&rsquo;s repos has a remote on {host}.
        </p>
      ) : (
        onHost.map((r) => (
          <label key={r.name} className="relative flex min-h-11 items-center gap-2 text-xs lg:min-h-8" htmlFor={`land-repo-${r.name}`}>
            <input
              id={`land-repo-${r.name}`}
              type="checkbox"
              className={CHOICE_INPUT}
              checked={chosen.includes(r.name)}
              onChange={(e) => onChange(e.target.checked ? [...chosen, r.name] : chosen.filter((x) => x !== r.name))}
            />
            <CheckMark />
            <span className="min-w-0 break-words">
              {r.name} <span className="font-mono text-muted-foreground">{r.remoteUrl}</span>
            </span>
          </label>
        ))
      )}
    </fieldset>
  );
}
