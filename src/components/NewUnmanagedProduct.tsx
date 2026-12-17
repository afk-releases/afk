"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { Product } from "@/lib/domain/products";
import type { Scope } from "@/lib/scope";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TeamsPayload } from "@/lib/domain/teams";
import PageHeader from "./PageHeader";
import { useStatusRefresh } from "./StatusProvider";
import { useWrite } from "./useWrite";
import { useDetail } from "@/lib/client-data";
import WhoRunsIt from "./WhoRunsIt";
import PressRefusal from "./PressRefusal";
import WhereItLives, { initialRows, rowsReady, rowsToAdd } from "./WhereItLives";
import ConnectionDialog from "./ConnectionDialog";
import type { ConnectionChoice } from "./ConnectionsCard";
import type { ClientConnectionView } from "@/lib/connections/connect";
import type { ProductKind } from "@/lib/connections/types";

/**
 * New product, for one another team runs (AFK-2647, board 1 of AFK-2418's
 * design): its name and who runs it, then where it lives (AFK-2649), on a
 * page of its own because that is a set of connections, each with a check.
 * It takes no goals, since afk sets none of its intent. Choosing afk goes
 * back to the client's Overview, whose New product dialog makes a product
 * afk runs.
 *
 * Adding it checks every connection again on the server, makes the product
 * unmanaged with no repos and its connections, and opens it. *Run by* names
 * the client's team that runs it, or a new team of its name (AFK-14294).
 */
export default function NewUnmanagedProduct({ scope, name: initialName }: { scope: Extract<Scope, { kind: "client" }>; name: string }) {
  const router = useRouter();
  const refreshStatus = useStatusRefresh();
  const [name, setName] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState(initialRows);
  // A product is an Admin's of its client to make (AFK-1267), as the route manifest says.
  const send = useWrite("POST", "/api/products", { kind: "client", id: scope.id });
  const base = `/api/clients/${encodeURIComponent(scope.id)}/connections`;
  const at = { kind: "client" as const, id: scope.id };
  const check = useWrite("POST", `${base}/check`, at);
  // Where it lives picks the client's connections (AFK-9810), and Add a connection… makes one there.
  const read = useDetail<{ connections: ClientConnectionView[]; githubInstall?: boolean }>(base, { pollMs: null });
  const connect = useWrite("POST", base, at);
  const installSend = useWrite("POST", `${base}/github`, at);
  const [adding, setAdding] = useState<ProductKind | null>(null);
  // The client's team that runs it, or none named for a new one of its name (AFK-14294).
  const [team, setTeam] = useState<{ teamId?: string }>({});
  const choices: ConnectionChoice[] | null =
    read.data?.connections.map((c) => ({ id: c.id, name: c.name, signIn: c.signIn, tool: c.tool, reach: c.reach, kinds: c.kinds, identityLine: c.identityLine, apart: c.apart, apartAt: c.apartAt })) ?? null;
  const makes = send !== null;
  const overview = `/c/${encodeURIComponent(scope.slug)}`;
  const trimmed = name.trim();
  const ready = rowsReady(rows);

  async function add() {
    if (!send) return;
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; product: Product; connectionsError?: string }>({
      body: { name: trimmed, clientId: scope.id, managed: false, connections: rowsToAdd(rows, choices ?? []), ...team },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    refreshStatus();
    const slug = encodeURIComponent(res.data.product.slug);
    // A connection that wasn't written after the product was: Settings is where it is connected again.
    router.push(res.data.connectionsError ? `/p/${slug}/settings#connections` : `/p/${slug}`);
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader parent={{ href: overview, label: "Overview" }} title="New product" />
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5 lg:px-6">
          <section className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor="unmanaged-product-name" className="text-xs text-muted-foreground">
                Name
              </Label>
              <Input
                id="unmanaged-product-name"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && trimmed && ready && makes && !saving && add()}
              />
            </div>
            <RunBy clientId={scope.id} productName={trimmed} toAfk={() => router.push(`${overview}?new=${encodeURIComponent(trimmed)}`)} onChange={setTeam} />
          </section>
          <WhereItLives
            rows={rows}
            choices={choices}
            onChange={(kind, row) => setRows((r) => ({ ...r, [kind]: row }))}
            check={check}
            onAdd={connect ? setAdding : null}
            clientName={scope.name}
            clientHref={`${overview}/settings#connections`}
            failure={read.failure}
          />
          {adding && (
            <ConnectionDialog
              clientName={scope.name}
              check={check}
              connect={connect}
              install={read.data?.githubInstall ? installSend : null}
              onClose={() => setAdding(null)}
              onDone={(id) => {
                const kind = adding;
                setAdding(null);
                read.refresh();
                setRows((r) => ({ ...r, [kind]: { ...r[kind], connectionId: id, checked: null, error: null } }));
              }}
            />
          )}
          {!makes && <p className="text-xs text-muted-foreground">Only an Admin of {scope.name} adds a product to it.</p>}
          <PressRefusal line={error} />
          {!ready && <p className="text-xs text-muted-foreground">Check the code, and each other row you picked, to add the product.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={add} disabled={saving || !trimmed || !ready || !makes}>
              {saving ? "Adding…" : trimmed ? `Add ${trimmed}` : "Add"}
            </Button>
            <Button variant="ghost" onClick={() => router.push(overview)} disabled={saving}>
              Cancel
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** *Run by*'s value for a new team of the product's own name. */
const NEW_TEAM = "new";

/**
 * Who runs it, and which of the client's teams (AFK-14294): one of them, or
 * a new team of the product's name, with no holder yet. Choosing afk goes
 * back to the client's New product dialog (`toAfk`).
 */
function RunBy({ clientId, productName, toAfk, onChange }: { clientId: string; productName: string; toAfk: () => void; onChange: (team: { teamId?: string }) => void }) {
  const teams = useDetail<TeamsPayload>(`/api/clients/${encodeURIComponent(clientId)}/teams`, { pollMs: null });
  const [value, setValue] = useState(NEW_TEAM);
  const items: Record<string, string> = { [NEW_TEAM]: productName ? `A new team, ${productName}` : "A new team named after it" };
  for (const t of teams.data?.teams ?? []) items[t.id] = t.name;
  const pick = (v: string) => {
    setValue(v);
    onChange(v === NEW_TEAM ? {} : { teamId: v });
  };
  return (
    <>
      <WhoRunsIt value="team" onChange={(runner) => runner === "afk" && toAfk()} />
      <div className="flex flex-col gap-1">
        <Label className="text-xs text-muted-foreground">Run by</Label>
        <Select items={items} value={value} onValueChange={(v) => pick(v as string)}>
          <SelectTrigger className="w-full" aria-label="Run by">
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
      </div>
    </>
  );
}
