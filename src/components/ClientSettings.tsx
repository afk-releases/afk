"use client";

import { SiemExportCard } from "./SiemExportCard";
import Link from "next/link";
import { useState } from "react";
import { type ClientDetail } from "@/lib/domain/route-contracts";
import { useDetail } from "@/lib/client-data";
import PoolCard from "./PoolCard";
import { settingsHref } from "@/lib/scope";
import Loading from "./Loading";
import RefPrefixCard from "./RefPrefixCard";
import Credentials from "./Credentials";
import DeliverySecrets from "./DeliverySecrets";
import Card from "./SettingsCard";
import ClientConnectionsCard from "./ClientConnectionsCard";
import { ClientAllowListCard } from "./AllowListCard";
import { ClientClickOpPlatformsCard } from "./ClickOpPlatformsCard";
import ModelsCard from "./ModelsCard";
import { ApproversCard, PeopleCard } from "./PeopleCards";
import { ApprovalsNeededCard } from "./ApprovalsCards";
import ReachCards from "./ReachCards";
import { useSettingsScope } from "./SettingsScope";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { useMay } from "./SightProvider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * A client's Settings (AFK-980): the Claude accounts its sessions run on (its pool, AFK-2757), the
 * cell that serves it where cells have joined, the prefix its todos are
 * minted under, and the credentials every one of its products inherits —
 * all moved off its Overview and its page header — with its
 * Models card (AFK-982) after Cell, and its reach (AFK-993) after
 * Credentials. It is `/c/<client>/settings`, and the
 * client tab above each of its products'.
 */
export default function ClientSettings({ clientId }: { clientId: string }) {
  const scope = useSettingsScope();
  // The store changes under us while a session works; poll to watch it.
  const { data, missing, failure, refresh } = useDetail<ClientDetail>(`/api/clients/${encodeURIComponent(clientId)}`);
  const client = data?.client ?? null;

  // The client's Admin, as the route's need says. Settings' fieldset doesn't
  // reach the picker, a base-ui Select whose popup is a portal (AFK-2771).
  const send = useWrite("PATCH", `/api/clients/${encodeURIComponent(clientId)}`, { kind: "client", id: clientId });
  // Only an Admin at All clients moves a client between cells (AFK-8378), and
  // only they are sent every cell: anyone else reads the one serving it.
  const movesCell = useMay("adminAll", { kind: "all" }) && send !== null;
  // A move of the client's cell, out until afk answers (AFK-4644): the picker locks and reads Moving….
  const [moving, setMoving] = useState(false);
  // A refused move reads under the picker (AFK-11246).
  const { failure: moveFailure, saying } = usePressFailure();
  async function patch(body: Record<string, unknown>, what: string) {
    if (!send) return;
    setMoving(true);
    try {
      await saying(what, send({ body }));
      await refresh();
    } finally {
      setMoving(false);
    }
  }

  // Settings shows the not-found page in place of the whole screen (AFK-1236).
  if (missing) return null;
  if (!client || !data) return <Loading failure={failure} />;

  const all = (section: string) => settingsHref(scope, "all", section);
  // Who sets a prefix of their own, which this one does not reach.
  const own = client.products.filter((p) => p.todoPrefix && p.status === "active");
  return (
    <>
      {/* The Claude accounts this client runs on (AFK-428): a pool of its
          own, or Same as All clients (AFK-2757). The accounts themselves are
          added and named at All clients. */}
      <PoolCard
        level={{ kind: "client", id: client.id }}
        name={client.name}
        parent={{ name: "All clients", level: { kind: "all" }, href: all("default-pool") }}
        accountsHref={all("model-accounts")}
      />

      {/* The cell that serves this client (AFK-811), beside its account: only
          where cells have joined, so never on a Mac; one in no cell reads No cell (AFK-9316). */}
      {(data.cellsJoined || client.cellId) && (
        <Card id="cell" label="Cell">
          <CellPicker
            cells={data.cells}
            value={client.cellId}
            moving={moving}
            may={movesCell}
            onPick={(cellId) => patch({ cellId }, "Could not change the cell")}
          />
          <PressRefusal line={moveFailure} />
          <p className="text-xs text-muted-foreground">
            Where {client.name}&apos;s sessions, checks, builds and environments
            run. Moving to another cell moves the namespaces and secrets
            there too.{" "}
            {movesCell ? (
              <>
                Cells are listed in{" "}
                <Link href={all("cells")} className="underline underline-offset-2">
                  All clients › Cells
                </Link>
                .
              </>
            ) : (
              <>Only an Admin at All clients moves {client.name} to another cell.</>
            )}
          </p>
        </Card>
      )}

      {/* What its sessions run on, over All clients' (AFK-982). */}
      <ModelsCard level={{ kind: "client", id: client.id }} name={client.name} parent="All clients" />

      {/* Who holds a role here, and who may approve (AFK-1037), as at a product. */}
      <PeopleCard scopeKey={`client:${client.id}`} name={client.name} />
      <ApproversCard scopeKey={`client:${client.id}`} name={client.name} />
      <ApprovalsNeededCard scopeKey={`client:${client.id}`} name={client.name} />
      <SiemExportCard url={`/api/clients/${encodeURIComponent(client.id)}/siem-export`} name={client.name} scopeLabel={`${client.name}'s record`} />

      <RefPrefixCard
        effective={data.todoPrefix.prefix}
        next={data.todoPrefix.next}
        help={
          <>
            What todos on {client.name}&apos;s products are numbered with,
            unless the product sets its own
            {data.todoPrefix.source === "default" && ". Nothing is set here, so it is the default"}
            {own.length > 0 &&
              `. ${own.map((p) => `${p.name} uses ${p.todoPrefix}-`).join(own.length > 2 ? ", " : " and ")}`}
            .
          </>
        }
      />

      {/* A product's Credentials card, one altitude up (AFK-607): each reaches
          its jobs on every product here. */}
      <Credentials
        base={`/api/clients/${encodeURIComponent(client.id)}/credentials`}
        frame={({ count, add, rows }) => (
          <Card id="credentials" section="Credentials" label={count ? `Credentials · ${count}` : "Credentials"} action={add}>
            <p className="text-xs text-muted-foreground">
              Files handed by job to the sessions on every one of{" "}
              {client.name}&apos;s products, each as an environment variable
              naming it, for what is one per client, such as a service
              principal&apos;s certificate. A product can add more in its
              Settings, but not give a variable to a job that one here already
              does. A missing file stops the session starting.
            </p>
            {count === 0 ? (
              <p className="text-xs text-muted-foreground">None yet. Products list their own in Settings.</p>
            ) : (
              rows
            )}
            <DeliverySecrets clientId={client.id} />
          </Card>
        )}
      />

      {/* The client's connections (AFK-9810), click-op platforms (AFK-11817) and allow-list (AFK-11819), which its products all reach. */}
      <ClientConnectionsCard client={{ id: client.id, name: client.name }} />
      <ClientClickOpPlatformsCard client={{ id: client.id, name: client.name }} />
      <ClientAllowListCard client={{ id: client.id, name: client.name }} />

      {/* Products' reach, grants and afk's reads (AFK-993). */}
      <ReachCards clientId={client.id} clientName={client.name} />
    </>
  );
}

/** The picker's stand-in for null: no cell serves the client. */
const NO_CELL = "__none";

/** Which cell serves a client (AFK-811): one of the cells joined to this hub, or none. */
function CellPicker({
  cells,
  value,
  moving,
  may,
  onPick,
}: {
  cells: ClientDetail["cells"];
  value: string | null;
  /** A move out: the picker locks and reads Moving… until afk answers. */
  moving: boolean;
  /** Whether this reader may move it: anyone else reads the cell in a disabled picker. */
  may: boolean;
  onPick: (cellId: string | null) => void;
}) {
  const items: Record<string, string> = {
    [NO_CELL]: "No cell",
    ...Object.fromEntries(cells.map((c) => [c.id, c.name])),
  };
  if (value && !items[value]) items[value] = "A forgotten cell";
  return (
    <Select
      items={items}
      value={value ?? NO_CELL}
      disabled={moving || !may}
      onValueChange={(v) => onPick(v === NO_CELL ? null : (v as string))}
    >
      {/* Named by its card's label, which has no id to point at (AFK-2665). */}
      <SelectTrigger className="w-full sm:w-72" aria-label="Cell">
        {moving ? <span>Moving…</span> : <SelectValue />}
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
