"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { Product } from "@/lib/domain/products";
import type { AllowListRow, AllowListView, ClientAllowListView } from "@/lib/gateway/allow-list-view";
import { useDetail } from "@/lib/client-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import { CHOICE_INPUT, CheckMark } from "@/components/ChoiceMark";
import { WHY_MAX, tooLongWords } from "@/lib/typed-bounds";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const AS = [
  { label: "Authorization: Bearer …", header: "authorization", prefix: "Bearer " },
  { label: "Authorization, as it is", header: "authorization", prefix: "" },
  { label: "x-api-key", header: "x-api-key", prefix: "" },
];
/** *Credential put in*'s None, as a value no variable's name can be. */
const NONE = " none";

const where = (host: string, port: number) => (port === 443 ? host : `${host}:${port}`);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** api.github.com as Reading CI puts its token in, while it is on. */
function ReadingCiRow({ repos }: { repos: string[] }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">api.github.com</span>
        <Badge className="border-0 bg-primary-soft text-primary">Inspected</Badge>
        <Badge className="border border-border bg-transparent text-muted-foreground">Reading CI</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        GET only, on {repos.join(" and ")}&rsquo;s Actions · puts in a read-only token from afk&rsquo;s GitHub App.
        Anything else there passes with no token.
      </p>
    </div>
  );
}

/**
 * A product's allow-list on its Settings (AFK-1006), as drawn on
 * design 2e069e0f: what its sessions may reach through their cell's egress
 * gateway (every list enforced since AFK-1008), Reading CI, the hosts its research
 * sessions keep reading with the Security lead's view, and what else it
 * reaches. A session proposes a host with set_egress or remove_egress, and
 * the Security lead judges it against the Security standard (AFK-2863);
 * here a Guardrail approver adds only a host research suggested, and on a
 * hub that addition, which widens the list, waits for another one in the
 * Inbox. The free Add a host and each host's
 * Remove went with TODO-73, since nobody pressed them.
 *
 * Its client's own list (AFK-11819) folds below its rows as *From
 * ⟨client⟩*, linked up to the client's Settings, where it is drawn whole.
 */
export default function AllowListCard({ product, clientHref }: { product: Product; clientHref: string }) {
  const url = `/api/products/${encodeURIComponent(product.id)}/egress`;
  const { data, refresh, failure } = useDetail<AllowListView>(url);
  const [adding, setAdding] = useState<{ host: string } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  // The write that is out: Reading CI shows Saving… beside its switch, a suggestion's Dismiss reads Dismissing…,
  // and Add host reads Adding…, each until afk answers (AFK-10591).
  const [busy, setBusy] = useState<"ci" | "add" | `dismiss ${string}` | null>(null);
  // An Admin's of the product. Settings' fieldset disables its native
  // controls for a Member, but not the switch, which is no form element (AFK-2034).
  const send = useWrite("POST", url, product.id);
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!data) {
    return (
      <Card id="allow-list" section="Allow-list" label="Allow-list">
        <Loading failure={failure} name="Allow-list" />
      </Card>
    );
  }

  async function act(which: NonNullable<typeof busy>, body: Record<string, unknown>) {
    if (!send) return false;
    setBusy(which);
    setSaid(null);
    const res = await send<{ error?: string }>({ body });
    if (!res.ok) {
      setBusy(null);
      setSaid(res.line);
      return false;
    }
    // The act's word stands until the list it changed is read back.
    await refresh();
    setBusy(null);
    if (res.status === 202) setSaid("Another Guardrail approver must approve that in the Inbox.");
    return true;
  }

  return (
    <Card
      id="allow-list"
      section="Allow-list"
      label={data.entries.length ? `Allow-list · ${data.entries.length}` : "Allow-list"}
    >
      <p className="text-xs text-muted-foreground">
        What {product.name}&rsquo;s sessions may reach on the internet besides afk&rsquo;s base list and {data.client.name}&rsquo;s allow-list. These sessions hold no
        credentials: where a host is inspected, afk puts the credential in on the way out. A session proposes a change,
        and the Security lead judges it against the Security standard. A host on no list is refused, and reached only
        by research.
      </p>
      {data.entries.length === 0 && <p className="text-sm text-muted-foreground">No hosts added yet.</p>}
      {data.entries.map((e) => (
        <EntryRow key={`${e.host}:${e.port}`} entry={e} />
      ))}
      {data.readingCi && data.ci?.repos.length ? <ReadingCiRow repos={data.ci.repos} /> : null}
      {data.reads?.map((r) => (
        <div key={`${r.hosts} ${r.under}`} className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm">{r.hosts}</span>
            <Badge className="border-0 bg-primary-soft text-primary">Inspected</Badge>
            <Badge className="border border-border bg-transparent text-muted-foreground">Read by every session</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {r.github ? "GET, and git fetch," : "Git fetch"} {r.whole ? "under" : "of"} {r.under} · puts in {r.client}&rsquo;s key from {r.connection}.{" "}
            {r.github ? "Anything else there passes with no key." : "Anything else there is refused."}
          </p>
        </div>
      ))}

      <FromClient name={data.client.name} href={clientHref} entries={data.client.entries} product={product.name} />

      <div className="mt-1 flex items-start gap-3 border-t border-border pt-2.5">
        <div className="flex-1">
          <p className="text-sm font-medium">Reading CI</p>
          <p className="text-xs text-muted-foreground">
            Lets sessions read this product&rsquo;s GitHub Actions runs and logs, and nothing else there, with a read-only
            token from afk. Switch it off once CI runs on afk&rsquo;s lander.
          </p>
          {data.readingCi && data.ci?.error && (
            <p className="mt-1 text-xs text-warning">
              {data.ci.error.charAt(0).toUpperCase()}
              {data.ci.error.slice(1).replace(/\.?$/, ".")}
            </p>
          )}
        </div>
        {busy === "ci" && (
          <span role="status" className="text-xs text-muted-foreground">
            Saving…
          </span>
        )}
        <Switch
          aria-label="Reading CI"
          checked={data.readingCi}
          disabled={!send}
          readOnly={busy !== null}
          onCheckedChange={(on) => void act("ci", { action: "ci", on })}
        />
      </div>

      {data.suggestions.length > 0 && (
        <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
          <h3 className="text-xs font-medium">Suggested from research · {data.suggestions.length}</h3>
          <p className="text-xs text-muted-foreground">
            Hosts this product&rsquo;s research sessions keep reading, with the Security lead&rsquo;s view of whether each is
            safe to allow.
          </p>
          {data.suggestions.map((s) => (
            <div key={s.host} className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm">{s.host}</span>
                {s.verdict === "safe" ? (
                  <Badge className="border-0 bg-success-soft text-success">Safe to allow</Badge>
                ) : (
                  <Badge className="border border-border bg-transparent text-muted-foreground">Not judged yet</Badge>
                )}
                <span className="text-2xs text-muted-foreground">
                  {s.fetches} reads on {s.days} days
                </span>
                <span className="ml-auto flex gap-1.5">
                  <Button variant="ghost" size="sm" disabled={busy !== null} focusableWhenDisabled onClick={() => void act(`dismiss ${s.host}`, { action: "dismiss", host: s.host })}>
                    {busy === `dismiss ${s.host}` ? "Dismissing…" : "Dismiss"}
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setAdding({ host: s.host })}>
                    Add
                  </Button>
                </span>
              </div>
              <p className="text-2xs text-muted-foreground">
                {s.verdict === "safe" && s.why ? `Security lead: ${s.why}` : "The Security lead looks at it next time it is woken."}
              </p>
            </div>
          ))}
        </div>
      )}

      {(data.base.length > 0 || data.siblings.length > 0) && (
        <details className="mt-1 border-t border-border pt-2.5 text-xs">
          <summary className="min-h-11 cursor-pointer lg:min-h-0">
            Also reached · afk&rsquo;s base list, {data.base.length} hosts
            {data.siblings.length > 0 ? `, and the client's other products, ${data.siblings.length} ${data.siblings.length === 1 ? "host" : "hosts"}` : ""}
          </summary>
          <p className="mt-1.5 font-mono text-2xs break-words text-muted-foreground">{data.base.join(" · ")}</p>
          {data.siblings.length > 0 && (
            <p className="mt-1.5 text-2xs text-muted-foreground">
              {data.siblings.map((s) => `${where(s.host, s.port)} (${s.product})`).join(" · ")}
            </p>
          )}
        </details>
      )}
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
      {adding && (
        <AddHost
          product={product}
          host={adding.host}
          variables={data.variables}
          adding={busy === "add"}
          onClose={() => setAdding(null)}
          onAdd={async (body) => {
            if (await act("add", body)) setAdding(null);
          }}
        />
      )}
    </Card>
  );
}

/** One host's row: its host, port and mode, what it allows and puts in, and why, with `note` ending its why line. */
function EntryRow({ entry: e, note }: { entry: AllowListRow; note?: string }) {
  const why = [e.why, note].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">{e.host}</span>
        {e.port !== 443 && <Badge className="border border-border bg-transparent text-muted-foreground">Port {e.port}</Badge>}
        {e.mode === "inspect" ? (
          <Badge className="border-0 bg-primary-soft text-primary">Inspected</Badge>
        ) : (
          <Badge className="border border-border bg-transparent text-muted-foreground">Tunnelled</Badge>
        )}
      </div>
      {e.lines.length > 0 && <p className="text-xs text-muted-foreground">{e.lines.join(" · ")}</p>}
      {why && <p className="text-2xs text-muted-foreground">{why}</p>}
    </div>
  );
}

/**
 * The client's own list on a product's card (AFK-11819, row A4): a fold
 * *From ⟨client⟩ · n*, closed by default, linked up to the client's
 * Settings, where it is drawn; a row the product's own entry stands in for
 * says so.
 */
function FromClient({ name, href, entries, product }: { name: string; href: string; entries: (AllowListRow & { own: boolean })[]; product: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {entries.length === 0 ? (
          <span className="text-xs font-medium text-muted-foreground">From {name} · 0</span>
        ) : (
          <Button variant="ghost" size="xs" aria-expanded={open} className="-ml-1.5 max-w-full min-w-0 pl-1.5 text-muted-foreground" onClick={() => setOpen((o) => !o)}>
            {open ? <ChevronDown /> : <ChevronRight />}
            <span className="truncate">From {name} · {entries.length}</span>
          </Button>
        )}
        <Link href={href} className="-my-2 ml-auto inline-flex min-h-11 shrink-0 items-center text-xs font-medium text-primary hover:underline lg:my-0 lg:min-h-0">
          {name}&rsquo;s Settings
        </Link>
      </div>
      {open &&
        entries.map((e) => <EntryRow key={`${e.host}:${e.port}`} entry={e} note={e.own ? `${product}'s own entry is used here` : undefined} />)}
    </div>
  );
}

/**
 * A client's own allow-list on its Settings (AFK-11819, rows A1 to A3):
 * what every product of the client and the client's own sessions reach.
 * Read only: a session on one of its products proposes a change, and that
 * product's Security lead judges it, so it keeps none of a product's
 * card's presses.
 */
export function ClientAllowListCard({ client }: { client: { id: string; name: string } }) {
  const { data, failure } = useDetail<ClientAllowListView>(`/api/clients/${encodeURIComponent(client.id)}/egress`);
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!data) {
    return (
      <Card id="allow-list" section="Allow-list" label="Allow-list">
        <Loading failure={failure} name="Allow-list" />
      </Card>
    );
  }
  return (
    <Card id="allow-list" section="Allow-list" label={data.entries.length ? `Allow-list · ${data.entries.length}` : "Allow-list"}>
      <p className="text-xs text-muted-foreground">
        What the sessions of every {client.name} product, and {client.name}&rsquo;s own sessions, may reach on the internet besides
        afk&rsquo;s base list. Where a host is inspected, afk puts in a credential from {client.name}&rsquo;s Credentials card on the
        way out. A session on any of {client.name}&rsquo;s products proposes a change, the Security lead of that product judges it
        against the product&rsquo;s Security standard, and the other products&rsquo; Security leads are told.
      </p>
      {data.entries.length === 0 && <p className="text-sm text-muted-foreground">No hosts added yet.</p>}
      {data.entries.map((e) => (
        <EntryRow key={`${e.host}:${e.port}`} entry={e} />
      ))}
    </Card>
  );
}

function AddHost({
  product,
  host: initial,
  variables,
  adding,
  onClose,
  onAdd,
}: {
  product: Product;
  host: string;
  variables: string[];
  /** Whether its add is out: Add host then reads Adding…, locked but keeping focus. */
  adding: boolean;
  onClose: () => void;
  onAdd: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [host, setHost] = useState(initial);
  const [port, setPort] = useState("443");
  const [mode, setMode] = useState<"tunnel" | "inspect">("tunnel");
  const [methods, setMethods] = useState<string[]>([]);
  const [path, setPath] = useState("");
  const [credential, setCredential] = useState("");
  const [as, setAs] = useState(0);
  const [why, setWhy] = useState("");

  function submit() {
    const rule = methods.length || path.trim() ? [{ methods, ...(path.trim() ? { path: `^${escapeRe(path.trim())}(/.*)?$` } : {}) }] : [];
    const entry =
      mode === "tunnel"
        ? { mode }
        : {
            mode,
            ...(rule.length ? { rules: rule } : {}),
            ...(credential ? { inject: [{ header: AS[as].header, credential, ...(AS[as].prefix ? { prefix: AS[as].prefix } : {}) }] } : {}),
          };
    void onAdd({ action: "add", host, port: Number(port) || 443, entry, why });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a host to {product.name}</DialogTitle>
          <DialogDescription>
            Sessions of the client&rsquo;s other products reach this host with the same rules, never with the credential set here. On a hub,
            another Guardrail approver must approve a new host in the Inbox.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Host
            <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="api.example.com" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Port
            <Input value={port} inputMode="numeric" onChange={(e) => setPort(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">How it is reached</p>
          <Segmented
            label="How it is reached"
            options={[
              ["tunnel", "Tunnelled"],
              ["inspect", "Inspected"],
            ]}
            value={mode}
            onChange={setMode}
          />
          <p className="text-2xs text-muted-foreground">
            Tunnelled passes only TLS that names the host, unread, except on ports 22 and 80, where any traffic passes unread. Inspected lets afk put a credential in, or allow only some methods and paths.
          </p>
        </div>
        {mode === "inspect" && (
          <>
            <div className="flex flex-col gap-1.5">
              <p className="text-xs text-muted-foreground">Methods allowed</p>
              <div className="flex flex-wrap gap-3 text-xs">
                {METHODS.map((m) => (
                  // Each box is its label's, 44pt tall below lg (AFK-6858).
                  <label key={m} className="relative flex min-h-11 items-center gap-1.5 lg:min-h-6">
                    <input
                      type="checkbox"
                      className={CHOICE_INPUT}
                      checked={methods.includes(m)}
                      onChange={(e) => setMethods((x) => (e.target.checked ? [...x, m] : x.filter((y) => y !== m)))}
                    />
                    <CheckMark />
                    {m}
                  </label>
                ))}
              </div>
              <p className="text-2xs text-muted-foreground">None ticked allows any method.</p>
            </div>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Only paths starting with
              <Input className="font-mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="Any path" />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                Credential put in
                <Select items={{ [NONE]: "None", ...Object.fromEntries(variables.map((v) => [v, v])) }} value={credential || NONE} onValueChange={(v) => setCredential(v === NONE ? "" : (v as string))}>
                  <SelectTrigger className="w-full text-foreground" aria-label="Credential put in">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>None</SelectItem>
                    {variables.map((v) => (
                      <SelectItem key={v} value={v}>
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                As
                <Select items={Object.fromEntries(AS.map((a, i) => [String(i), a.label]))} value={String(as)} onValueChange={(v) => setAs(Number(v))} disabled={!credential}>
                  <SelectTrigger className="w-full text-foreground" aria-label="As">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AS.map((a, i) => (
                      <SelectItem key={a.label} value={String(i)}>
                        {a.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </>
        )}
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Why sessions need it
          <Input value={why} onChange={(e) => setWhy(e.target.value)} />
          {tooLongWords(why.trim().length, WHY_MAX) && <span className="text-destructive">{tooLongWords(why.trim().length, WHY_MAX)}</span>}
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={adding || !host.trim() || !why.trim() || why.trim().length > WHY_MAX} focusableWhenDisabled>
            {adding ? "Adding…" : "Add host"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
