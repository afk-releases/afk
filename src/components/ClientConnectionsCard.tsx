"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { CircleCheck, Ellipsis, ExternalLink, Eye, KeyRound, Pencil, Trash2 } from "lucide-react";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuInfo, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import ConnectionDialog, { type Changing } from "./ConnectionDialog";
import ReadUseDialog from "./ReadUseDialog";
import { CheckLine, ConnectionName, HostKeyBox, isGitHub, keyLabel, lapseWords, whoWords, type ShownKey } from "./ConnectionFields";

/** What a deploy key's Check found of its host's keys: each key it shows, and whether the pinned one is among them (AFK-9811). */
type HostKeyFound = { keys: ShownKey[]; pinned: "none" | "matches" | "changed" };

/** A connection's host, as its words name it: `gitlab.acme.dev`. */
function hostOfReach(reach: string): string {
  try {
    return new URL(reach).hostname;
  } catch {
    return reach;
  }
}

type Read = { connections: ClientConnectionView[]; githubInstall?: boolean; githubApp?: "checked" | "give" | null };

/**
 * Settings › Connections at a client (AFK-9810, `client-connections.html`),
 * after Credentials: each connection the client owns on the model-account
 * row, with how afk signs in, whose credential it is, when it lapses and
 * when Check last ran, then one line for each product's use of it in the
 * act's words. ⋯ holds each setting as its own item, and while something
 * uses the connection, *Disconnect…* gives way to what uses it. A Vercel
 * team (AFK-9817) is one of them: each product's Vercel target delivers
 * through it. So is an installation of afk's GitHub App (AFK-9812), with
 * the client's products' repos it reaches that still land by their own
 * remote beneath it, each with *Land through it*.
 */
export default function ClientConnectionsCard({ client }: { client: { id: string; name: string } }) {
  const base = `/api/clients/${encodeURIComponent(client.id)}/connections`;
  const scope = { kind: "client" as const, id: client.id };
  const { data, failure, refresh } = useDetail<Read>(base);
  const connect = useWrite("POST", base, scope);
  const check = useWrite("POST", `${base}/check`, scope);
  const installSend = useWrite("POST", `${base}/github`, scope);
  // afk's Vercel integration installs on Vercel in another tab (AFK-9817): coming back to this one reads the list again.
  const vercelInstall = useWrite("POST", `${base}/vercel`, scope);
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [refresh]);
  const [adding, setAdding] = useState(false);
  const connections = data?.connections ?? null;
  const install = data?.githubInstall ? installSend : null;
  const appMode = data?.githubApp ?? null;
  return (
    <Card
      id="connections"
      section="Connections"
      label={connections?.length ? `Connections · ${connections.length}` : "Connections"}
      action={
        connect && (
          <Button size="sm" variant="link" className="text-xs" onClick={() => setAdding(true)}>
            + Connection
          </Button>
        )
      }
    >
      <p className="text-xs text-muted-foreground">
        Where afk reaches {client.name}&rsquo;s code, trackers, wikis and Vercel teams. Each key stays on afk&rsquo;s server and never reaches a session.
        Each product picks what it uses in its own Settings.
      </p>
      {connections === null ? (
        <Loading failure={failure} name="Connections" />
      ) : connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">None yet.</p>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {connections.map((c) => (
            <ConnectionRow key={c.id} clientId={client.id} clientName={client.name} connection={c} check={check} install={install} appInstall={installSend} appMode={appMode} onChanged={refresh} />
          ))}
        </div>
      )}
      {adding && (
        <ConnectionDialog
          clientName={client.name}
          check={check}
          connect={connect}
          install={install}
          vercelInstall={vercelInstall}
          appMode={appMode}
          appInstall={installSend}
          onClose={() => setAdding(false)}
          onDone={() => (setAdding(false), refresh())}
        />
      )}
    </Card>
  );
}

/** One connection, on the model-account row. */
function ConnectionRow({
  clientId,
  clientName,
  connection: c,
  check,
  install,
  appInstall,
  appMode,
  onChanged,
}: {
  clientId: string;
  clientName: string;
  connection: ClientConnectionView;
  check: ReturnType<typeof useWrite>;
  install: ReturnType<typeof useWrite>;
  appInstall: ReturnType<typeof useWrite>;
  appMode: "checked" | "give" | null;
  /** A read of the connections, which a press awaits before its word lifts. */
  onChanged: () => Promise<unknown>;
}) {
  const url = `/api/clients/${encodeURIComponent(clientId)}/connections/${encodeURIComponent(c.id)}`;
  const scope = { kind: "client" as const, id: clientId };
  const patch = useWrite("PATCH", url, scope);
  const remove = useWrite("DELETE", url, scope);
  const pin = useWrite("POST", `${url}/host-key`, scope);
  const [open, setOpen] = useState<"change" | "rename" | "read" | "disconnect" | null>(null);
  const [checking, setChecking] = useState(false);
  const [said, setSaid] = useState<{ line?: string; error?: string } | null>(null);
  // What a deploy key's Check found of its host's keys (AFK-9811).
  const [keys, setKeys] = useState<HostKeyFound | null>(null);
  const [pinning, setPinning] = useState(false);
  const reader = isGitHub(c.tool);
  // afk's GitHub App installs on more repos through the checked flow, where the App can run it (AFK-9812).
  const app = c.tool === "github-app";
  // afk's Vercel integration's installation has no key to change: it is installed again from Vercel (AFK-9817).
  const integration = c.identity.kind === "integration";

  async function checkAgain() {
    if (!patch) return;
    setChecking(true);
    setSaid(null);
    setKeys(null);
    const res = await patch<{ error?: string; hostKey?: HostKeyFound }>({ body: {} });
    setChecking(false);
    if (!res.ok) return setSaid({ error: res.line });
    if (res.data.hostKey) setKeys(res.data.hostKey);
    if (!res.data.hostKey || res.data.hostKey.pinned === "matches") setSaid({ line: c.deployKey ? "Checked: the host still shows the key afk pinned." : "Checked: afk still reaches it." });
    onChanged();
  }

  async function confirm(key: ShownKey) {
    if (!pin) return;
    setPinning(true);
    setSaid(null);
    const res = await pin<{ error?: string }>({ body: { line: key.line } });
    if (!res.ok) {
      setPinning(false);
      return setSaid({ error: res.line });
    }
    // Confirming… stands until the connection is read back with the key pinned.
    await onChanged();
    setPinning(false);
    setKeys(null);
    setSaid({ line: `Host key ${keyLabel(key)} confirmed: afk fetches and pushes through it now.` });
  }

  const changing: Changing = { id: c.id, tool: c.tool, reach: c.reach, name: c.name, identityKind: c.identity.kind };
  return (
    <div className="flex flex-col gap-0.5 py-3" data-connection={c.id}>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2.5">
          <ConnectionName c={c} />
          <span className="text-xs text-muted-foreground sm:ml-auto sm:shrink-0">{c.signIn}</span>
        </div>
        {(patch || remove) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={`More for ${c.name}`}
                  aria-label={`More for ${c.name}`}
                  data-usage="More for a connection"
                  className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                />
              }
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {patch && (
                <DropdownMenuItem onClick={checkAgain}>
                  <CircleCheck />
                  Check
                </DropdownMenuItem>
              )}
              {patch && !integration && (app ? appMode === "checked" && appInstall !== null : reader ? install !== null : true) && (
                <DropdownMenuItem onClick={() => setOpen("change")}>
                  {reader || app ? <ExternalLink /> : <KeyRound />}
                  {reader || app ? "Install on more repos" : (c.tool === "git" && !c.deployKey) || c.tool === "vercel" ? "Change token…" : "Change key…"}
                </DropdownMenuItem>
              )}
              {patch && (c.tool === "confluence" || c.tool === "github" || (c.tool === "git" && /^https:\/\//i.test(c.reach))) && (
                // What every session of the client reads through it (AFK-9816): a wiki's spaces, or code the gateway can put a key in for (AFK-9815).
                <DropdownMenuItem onClick={() => setOpen("read")}>
                  <Eye />
                  Read by every session…
                </DropdownMenuItem>
              )}
              {patch && (
                <DropdownMenuItem onClick={() => setOpen("rename")}>
                  <Pencil />
                  Rename…
                </DropdownMenuItem>
              )}
              {remove && <DropdownMenuSeparator />}
              {remove && !c.inUse && (
                <DropdownMenuItem variant="destructive" onClick={() => setOpen("disconnect")}>
                  <Trash2 />
                  Disconnect…
                </DropdownMenuItem>
              )}
              {remove && c.inUse && <DropdownMenuInfo className="max-w-64 text-pretty">{c.inUse}</DropdownMenuInfo>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {whoWords(c)} · {lapseWords(c.lapsesAt, c.tool, c.identity.kind)} · checked {format(new Date(c.checkedAt), "d MMM yyyy")}
      </p>
      {c.uses.map((u) => (
        <p key={u.id} className="text-xs text-muted-foreground">
          {u.purpose === "read" && !u.productId ? (
            `Every session of ${clientName}`
          ) : u.productSlug ? (
            <Link href={`/p/${encodeURIComponent(u.productSlug)}/settings#connections`} className="underline underline-offset-2 hover:text-foreground">
              {u.productName}
            </Link>
          ) : (
            `Every product of ${clientName}`
          )}{" "}
          {u.words}
        </p>
      ))}
      {app && c.landable && c.landable.length > 0 && <LandThrough clientId={clientId} connection={c} onChanged={onChanged} />}
      {checking && <p className="text-xs text-muted-foreground">Checking…</p>}
      {keys && (
        <HostKeyBox host={hostOfReach(c.reach)} keys={keys.keys} pinned={keys.pinned} pin={c.hostKey} busy={pinning} onConfirm={pin ? confirm : null} />
      )}
      {said && <CheckLine line={said.line} error={said.error} />}
      {open === "change" && patch && (
        <ConnectionDialog
          clientName={clientName}
          check={check}
          connect={patch}
          install={install}
          appMode={appMode}
          appInstall={appInstall}
          changing={changing}
          onClose={() => setOpen(null)}
          onDone={() => (setOpen(null), onChanged())}
        />
      )}
      {open === "read" && patch && (
        <ReadUseDialog clientName={clientName} connection={c} send={patch} onClose={() => setOpen(null)} onDone={() => (setOpen(null), onChanged())} />
      )}
      {open === "rename" && patch && <RenameDialog connection={c} send={patch} onClose={() => setOpen(null)} onDone={() => (setOpen(null), onChanged())} />}
      {open === "disconnect" && remove && <DisconnectDialog connection={c} send={remove} onClose={() => setOpen(null)} onDone={() => (setOpen(null), onChanged())} />}
    </div>
  );
}

/**
 * *Land through it* under an installation of afk's GitHub App (AFK-9812,
 * `client-connections.html`): each repo of the client's products the
 * installation reaches that still lands by its own remote, with the press
 * that writes the product's land use, so its next landing pushes main as
 * the App. Drawn only for whom the route lets press it.
 */
function LandThrough({ clientId, connection: c, onChanged }: { clientId: string; connection: ClientConnectionView; onChanged: () => Promise<unknown> }) {
  const send = useWrite("POST", `/api/clients/${encodeURIComponent(clientId)}/connections/${encodeURIComponent(c.id)}/land`, { kind: "client", id: clientId });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = c.landable ?? [];
  const products = [...new Set(rows.map((r) => r.productName))];
  const whose = products.length === 1 ? `${products[0]}’s repos` : "your products’ repos";
  async function land(r: NonNullable<ClientConnectionView["landable"]>[number]) {
    if (!send) return;
    setBusy(r.github);
    setError(null);
    const res = await send<{ error?: string }>({ body: { productId: r.productId, repo: r.repo } });
    if (!res.ok) {
      setBusy(null);
      return setError(res.line);
    }
    // Landing through it… stands until the connections are read back without the repo.
    await onChanged();
    setBusy(null);
  }
  return (
    <div className="mt-1 flex flex-col">
      <p className="text-xs text-muted-foreground">
        It reaches {rows.length} more of {whose}, which still land{rows.length === 1 ? "s" : ""} by {rows.length === 1 ? "its" : "their"} own remote:
      </p>
      {rows.map((r) => (
        <div key={`${r.productId}/${r.repo}`} className="ml-0.5 flex min-h-7 flex-wrap items-center gap-x-3 border-l border-border py-1 pl-3 text-xs">
          {/* The repo on a line of its own below sm, so a long name never squeezes into a column (Verify F4). */}
          <span className="min-w-0 basis-full font-mono text-2xs [overflow-wrap:anywhere] sm:flex-1 sm:basis-auto">{r.github}</span>
          <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
            {r.productName}, repo {r.repo}
          </span>
          {send && (
            <Button
              size="sm"
              variant="link"
              className="text-xs"
              disabled={busy !== null}
              focusableWhenDisabled
              aria-label={busy === r.github ? `Landing through it… ${r.github}` : `Land ${r.github} through it`}
              onClick={() => land(r)}
            >
              {busy === r.github ? "Landing through it…" : "Land through it"}
            </Button>
          )}
        </div>
      ))}
      <CheckLine error={error} />
    </div>
  );
}

function RenameDialog({ connection: c, send, onClose, onDone }: { connection: ClientConnectionView; send: NonNullable<ReturnType<typeof useWrite>>; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(c.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    const res = await send<{ error?: string }>({ body: { name } });
    setBusy(false);
    if (!res.ok) return setError(res.line);
    onDone();
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Rename {c.name}</DialogTitle>
          <DialogDescription className="text-xs">An empty name puts back where it reaches and the system.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`rename-${c.id}`} className="text-xs">
            Name
          </Label>
          <Input id={`rename-${c.id}`} value={name} maxLength={120} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !busy && save()} />
        </div>
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy} focusableWhenDisabled>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DisconnectDialog({ connection: c, send, onClose, onDone }: { connection: ClientConnectionView; send: NonNullable<ReturnType<typeof useWrite>>; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go() {
    setBusy(true);
    const res = await send<{ error?: string }>();
    setBusy(false);
    if (!res.ok) return setError(res.line);
    onDone();
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Disconnect {c.name}?</DialogTitle>
          <DialogDescription className="text-xs">afk forgets the key and stops reaching {c.reach}. The connection&rsquo;s expiry entries go too.</DialogDescription>
        </DialogHeader>
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Keep it
          </Button>
          <Button variant="destructive" onClick={go} disabled={busy} focusableWhenDisabled>
            {busy ? "Disconnecting…" : "Disconnect"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
