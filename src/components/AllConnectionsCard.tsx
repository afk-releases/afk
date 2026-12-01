"use client";

import { useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { useDetail } from "@/lib/client-data";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import Loading from "./Loading";
import { useReadsAtAll, useWrite } from "./useWrite";
import { CheckLine, ConnectionName, lapseWords, whoWords } from "./ConnectionFields";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Read = {
  clients: { clientId: string; clientName: string; clientSlug: string; connections: ClientConnectionView[] }[];
  /** Another host's entries the move found no client for (AFK-9811). */
  unclaimed?: ClientConnectionView[];
  /** The clients one may be given to. */
  choices?: { id: string; name: string }[];
};

function Lead() {
  return <p className="text-xs text-muted-foreground">Every client&rsquo;s connections, read-only. Each client adds and changes its own connections in Settings.</p>;
}

/**
 * All clients › Connections (AFK-9810, `all-connections.html`): every
 * client's connections, grouped by client and read-only, each group linking
 * to the client's Settings. Below the clients, *No client's yet* lists each
 * Another host entry whose repos no product named when it moved, with
 * *Give to a client…* (AFK-9811). Anyone but an Admin at All clients is
 * told who sees them, and nothing is read (`all-reader.html`).
 */
export default function AllConnectionsCard() {
  if (!useReadsAtAll("/api/connections")) {
    return (
      <Card id="connections" section="Connections" label="Connections">
        <Lead />
        <OnlyAdminAllSees what="every client’s connections" />
      </Card>
    );
  }
  return <ReadConnections />;
}

function ReadConnections() {
  const { data, failure, refresh } = useDetail<Read>("/api/connections", { pollMs: null });
  const unclaimed = data?.unclaimed ?? [];
  const count = (data?.clients.reduce((n, g) => n + g.connections.length, 0) ?? 0) + unclaimed.length;
  return (
    <Card id="connections" section="Connections" label={count ? `Connections · ${count}` : "Connections"}>
      <Lead />
      {!data ? (
        <Loading failure={failure} name="Connections" />
      ) : data.clients.length === 0 && unclaimed.length === 0 ? (
        <p className="text-xs text-muted-foreground">No client has a connection yet.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {data.clients.map((g) => (
            <section key={g.clientId} aria-label={g.clientName} className="flex flex-col">
              <div className="flex flex-wrap items-baseline gap-x-2.5 max-lg:items-center">
                <h3 className="text-sm font-medium">{g.clientName}</h3>
                <Link href={`/c/${encodeURIComponent(g.clientSlug)}/settings#connections`} className="inline-flex min-h-11 items-center text-xs text-primary hover:underline lg:min-h-0">
                  {g.clientName}&rsquo;s Settings
                </Link>
              </div>
              <ul className="flex flex-col divide-y divide-border">
                {g.connections.map((c) => (
                  <li key={c.id} className="flex flex-col gap-0.5 py-2">
                    <div className="flex min-w-0 flex-col sm:flex-row sm:items-center sm:gap-2.5">
                      <ConnectionName c={c} />
                      <span className="text-xs text-muted-foreground sm:ml-auto sm:shrink-0">{c.signIn}</span>
                    </div>
                    <span className="text-xs text-muted-foreground wrap-anywhere">
                      {whoWords(c)} · {lapseWords(c.lapsesAt, c.tool, c.identity.kind)} · checked {format(new Date(c.checkedAt), "d MMM yyyy")}
                    </span>
                    {c.uses.map((u) => (
                      <span key={u.id} className="min-w-0 break-words text-xs text-muted-foreground">
                        {u.productName ?? `Every product of ${g.clientName}`} {u.words}
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {unclaimed.length > 0 && (
            <section aria-label="No client's yet" className="flex flex-col">
              <h3 className="text-sm font-medium">No client&rsquo;s yet · {unclaimed.length}</h3>
              <ul className="flex flex-col divide-y divide-border">
                {unclaimed.map((c) => (
                  <Unclaimed key={c.id} connection={c} clients={data.choices ?? []} onGiven={refresh} />
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Card>
  );
}

/** The repos a connection of no client's names, from its uses: "infra/legacy-deploy". */
function namedRepos(c: ClientConnectionView): string {
  const words = c.uses.map((u) => u.words.replace(/^(lands on|imports) /, ""));
  return words.length <= 1 ? (words[0] ?? "no repo") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function Unclaimed({ connection: c, clients, onGiven }: { connection: ClientConnectionView; clients: { id: string; name: string }[]; onGiven: () => void }) {
  const give = useWrite("POST", `/api/connections/${encodeURIComponent(c.id)}/give`, { kind: "all" });
  const [open, setOpen] = useState(false);
  return (
    <li className="flex flex-col gap-0.5 py-2">
      <div className="flex min-w-0 flex-col sm:flex-row sm:items-center sm:gap-2.5">
        <ConnectionName c={c} />
        <span className="text-xs text-muted-foreground sm:ml-auto sm:shrink-0">{c.signIn}</span>
      </div>
      <span className="text-xs text-muted-foreground wrap-anywhere">
        {whoWords(c)} · {lapseWords(c.lapsesAt, c.tool, c.identity.kind)} · checked {format(new Date(c.checkedAt), "d MMM yyyy")}
      </span>
      <span className="min-w-0 break-words text-xs text-muted-foreground">
        Names {namedRepos(c)}, which no product names. It was an Another host entry before connections belonged to clients.
      </span>
      {give && (
        <Button size="sm" variant="link" className="self-start px-0 text-xs" onClick={() => setOpen(true)}>
          Give to a client…
        </Button>
      )}
      {open && give && <GiveDialog connection={c} clients={clients} send={give} onClose={() => setOpen(false)} onDone={() => (setOpen(false), onGiven())} />}
    </li>
  );
}

function GiveDialog({
  connection: c,
  clients,
  send,
  onClose,
  onDone,
}: {
  connection: ClientConnectionView;
  clients: { id: string; name: string }[];
  send: NonNullable<ReturnType<typeof useWrite>>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [clientId, setClientId] = useState(clients[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = Object.fromEntries(clients.map((k) => [k.id, k.name]));
  async function go() {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>({ body: { clientId } });
    setBusy(false);
    if (!res.ok) return setError(res.line);
    onDone();
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Give {c.name} to a client</DialogTitle>
          <DialogDescription className="text-xs">
            The client then owns it: an Admin of the client changes and disconnects it, and the client&rsquo;s products land {namedRepos(c)} through it once one names it. afk moves the key to the
            client and never shows it.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <span id={`give-${c.id}`} className="text-xs text-muted-foreground">
            Client
          </span>
          <Select items={items} value={clientId} onValueChange={(v) => (setClientId(v as string), setError(null))}>
            <SelectTrigger className="w-full" aria-labelledby={`give-${c.id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {clients.map((k) => (
                <SelectItem key={k.id} value={k.id}>
                  {k.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={go} disabled={busy || !clientId} focusableWhenDisabled>
            {busy ? "Giving…" : "Give"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
