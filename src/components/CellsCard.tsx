"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { format } from "date-fns/format";
import { Check, ChevronDown, Copy, Ellipsis, Minus, Pause, Play, Plus, Trash2 } from "lucide-react";
import { pressFailure, useDetail } from "@/lib/client-data";
import type { Sent } from "@/lib/write-gate";
import { momentNearWords } from "@/lib/moment-words";
import type { CellCard, CellChart, CellGatewayConfig, CellShareRow, CellUnclaimed, PauseStrength } from "@/lib/cells/types";
import { GATEWAY_CONFIG_LIMIT, GATEWAY_CONFIG_WARN, gatewayConfigLevel, kb } from "@/lib/cells/gateway-config";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import CapStepper from "./CapStepper";
import Loading, { ReadFailed } from "./Loading";
import { useStatusRefresh } from "./StatusProvider";
import RefText from "./RefText";
import type { FullCopyLine } from "@/lib/environments/full-copy-lines";
import { ScrollRegion } from "./ScrollRegion";
import PressRefusal from "./PressRefusal";
import { readAfter, usePressFailure } from "./usePressFailure";
import { useRecordedPress } from "./useRecordedPress";
import { useReadsAtAll, useWrite, type Sender } from "./useWrite";
import { PROVIDER_LABEL, type AccountProvider } from "@/lib/domain/clients";

/**
 * The Cells card (AFK-811; AFK-1188), on the Macs card's pattern. Per cell:
 * where it runs, connected or last seen, its room and its pause, and the
 * clients it serves. Off a hub there is one cell, the machine afk runs on,
 * whose ceiling ("Do sessions at once") is the global Do cap moved here; a
 * hosted cell's room is its memory budget, which its chart sets. Pause has
 * three strengths, drawn on design 0df70ed4 (AFK-1188): a pause holding
 * offers only the stronger ones, and Resume. No provider of Claude: a
 * client's account chooses that, never its cell (AFK-825). `⋯` forgets a
 * hosted cell; *Add a cell…* mints the join token a cell chart's install
 * takes, on a hub. A client whose namespaces a cell holds that this hub
 * neither assigns it nor released is kept, unclaimed (AFK-3154), and
 * *Remove…* beside it drains them.
 */

interface CellsView {
  hub: boolean;
  chart: CellChart | null;
  cells: CellCard[];
  /** Each live full copy of afk (AFK-3161). */
  fullCopies?: FullCopyLine[];
}

export default function CellsCard() {
  // The cells are an Admin's at All clients alone: anyone else is told so, and nothing is read (AFK-5740).
  if (!useReadsAtAll("/api/cells")) {
    return (
      <Card id="cells" section="Cells" label="Cells">
        <OnlyAdminAllSees what="the cells" />
      </Card>
    );
  }
  return <ReadCells />;
}

function ReadCells() {
  const { data, failure, refresh } = useDetail<CellsView>("/api/cells");
  const [adding, setAdding] = useState(false);
  const [forgetting, setForgetting] = useState<CellCard | null>(null);
  const [draining, setDraining] = useState<{ cell: CellCard; unclaimed: CellUnclaimed } | null>(null);
  // An Admin's at All clients, as the routes' needs say; each cell's id is given at the press.
  const forget = useWrite("DELETE", "/api/cells/cell", { kind: "all" });
  // The client is the body's: only an Admin at All clients reads this card, and is every client's Admin.
  const release = useWrite("POST", "/api/cells/cell/release", { kind: "all" });
  const makeToken = useWrite("POST", "/api/cells/join-tokens", { kind: "all" });
  const cells = data?.cells ?? [];
  if (data && !data.hub && cells.length === 0) return null;
  return (
    <Card
      id="cells"
      section="Cells"
      label={data ? `Cells · ${cells.length}` : "Cells"}
      action={
        data?.hub && makeToken ? (
          <Button size="sm" variant="outline" data-usage="Add a cell" onClick={() => setAdding(true)}>
            Add a cell…
          </Button>
        ) : undefined
      }
    >
      {/* Until the cells answer, the lead names no kind of install (AFK-4708). */}
      {data && (
      <p className="text-xs text-muted-foreground">
        {data.hub ? (
          <>
            Each client&rsquo;s sessions, checks, builds and environments run in the client&rsquo;s cell, as far as
            the cell has room. Each client picks a cell in Settings.
            {data.chart && <> This hub sets chart {data.chart.version}.</>}
          </>
        ) : (
          <>
            Each client&rsquo;s Do sessions run in the client&rsquo;s cell, up to that cell&rsquo;s ceiling. On this
            Mac there is one cell, and every client runs there.
          </>
        )}
      </p>
      )}
      {!data ? (
        <Loading failure={failure} />
      ) : cells.length === 0 ? (
        <p className="text-sm text-muted-foreground">No cells yet. Add one to give clients somewhere to run.</p>
      ) : (
        cells.map((cell, i) => (
          <div key={cell.id} className={i > 0 ? "mt-1 border-t border-border pt-2.5" : ""}>
            <CellRow
              cell={cell}
              chart={data.chart}
              onChanged={refresh}
              onForget={forget ? () => setForgetting(cell) : undefined}
              onDrain={release ? (unclaimed) => setDraining({ cell, unclaimed }) : undefined}
            />
          </div>
        ))
      )}
      {data?.fullCopies && data.fullCopies.length > 0 && <FullCopies copies={data.fullCopies} />}
      {adding && makeToken && <AddCellDialog send={makeToken} onClose={() => setAdding(false)} />}
      {forgetting && forget && (
        <ForgetDialog
          cell={forgetting}
          onClose={() => setForgetting(null)}
          onForget={async () => {
            // Forgetting… stands until the card has read the cells back (AFK-11246).
            const res = await readAfter(forget({ url: `/api/cells/${encodeURIComponent(forgetting.id)}` }), refresh);
            if (res.ok) setForgetting(null);
            return res;
          }}
        />
      )}
      {draining && release && (
        <DrainDialog
          cell={draining.cell}
          unclaimed={draining.unclaimed}
          onClose={() => setDraining(null)}
          onDrain={async () => {
            const res = await readAfter(release({ url: `/api/cells/${encodeURIComponent(draining.cell.id)}/release`, body: { clientId: draining.unclaimed.clientId } }), refresh);
            if (res.ok) setDraining(null);
            return res;
          }}
        />
      )}
    </Card>
  );
}

/** The three strengths, mildest first, as the Pause menu says them. */
const STRENGTHS: { strength: PauseStrength; label: string; detail: string }[] = [
  {
    strength: "todos",
    label: "After running todos finish",
    detail: "No new Do starts. The Dos running now carry on until their todos close.",
  },
  {
    strength: "turn",
    label: "After the current turn",
    detail: "Each Do pushes the branch and rests when the turn ends. They come back when you resume.",
  },
  {
    strength: "now",
    label: "Now",
    detail: "Every Do\u2019s turn stops now and it rests where it is. The managers\u2019 scheduled runs wait too.",
  },
];

const ORDER: PauseStrength[] = ["todos", "turn", "now"];

/** How a pause holding is said on its badge. */
function pausedWords(strength: PauseStrength): string {
  return strength === "todos"
    ? "Paused after running todos finish"
    : strength === "turn"
      ? "Paused after the current turn"
      : "Paused now";
}

/**
 * A cell's Pause and Resume, an Admin's at All clients, as the route's need
 * says: the menu stays disabled until the card has read the cell back, and a
 * refusal reads on the cell's row, the thing its menu acts on (AFK-11246).
 */
function useCellPause(cellId: string, onChanged: () => unknown) {
  const refreshStatus = useStatusRefresh();
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  const patch = useWrite("PATCH", `/api/cells/${encodeURIComponent(cellId)}`, { kind: "all" });
  async function pause(next: PauseStrength | null) {
    if (!patch) return;
    setBusy(true);
    await saying(next === null ? "Could not resume the cell" : "Could not pause the cell", patch({ body: { pause: next } }));
    await onChanged();
    setBusy(false);
    refreshStatus();
  }
  return { busy, failure, patch, pause };
}

/** A list of refs as a sentence: "AFK-1 and AFK-2", "AFK-1, AFK-2 and 3 more". */
function refList(refs: string[]): string {
  if (refs.length <= 2) return refs.join(" and ");
  if (refs.length === 3) return `${refs[0]}, ${refs[1]} and ${refs[2]}`;
  return `${refs[0]}, ${refs[1]} and ${refs.length - 2} more`;
}

function CellRow({
  cell,
  chart,
  onChanged,
  onForget,
  onDrain,
}: {
  cell: CellCard;
  chart: CellChart | null;
  onChanged: () => unknown;
  /** Absent where this reader may not forget a cell. */
  onForget?: () => void;
  /** Absent where this reader may not remove namespaces. */
  onDrain?: (unclaimed: CellUnclaimed) => void;
}) {
  const { busy, failure, patch, pause } = useCellPause(cell.id, onChanged);
  const local = cell.kind === "local";
  // The ceiling the local cell's stepper draws, ahead of this card's own read; only that stepper sets it (AFK-11746).
  const [drawnCap, setDrawnCap] = useState<number | null>(null);
  const word =
    cell.state === "connected"
      ? "Connected"
      : cell.state === "offline" && cell.lastSeenAt
        ? `Last seen ${format(new Date(cell.lastSeenAt), "d MMM, HH:mm")}`
        : "Not connected yet";
  const where = [cell.provider, cell.cluster].filter(Boolean).join(" · ");
  const held = cell.pause?.strength ?? null;
  const stronger = STRENGTHS.filter((s) => held === null || ORDER.indexOf(s.strength) > ORDER.indexOf(held));

  const pauseMenu = patch && stronger.length > 0 && (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            data-usage={held ? "Pause a cell harder" : "Pause a cell"}
            className="data-popup-open:bg-primary-soft"
          />
        }
      >
        {held ? null : <Pause />}
        {held ? (stronger.length === 1 ? "Pause now" : "Pause harder") : "Pause"}
        <ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Pause {cell.name}</DropdownMenuLabel>
          {stronger.map((s, i) => (
            <Fragment key={s.strength}>
              {s.strength === "now" && i > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem
                variant={s.strength === "now" ? "destructive" : "default"}
                onClick={() => void pause(s.strength)}
                className="flex-col items-start gap-0.5 py-1.5"
              >
                <span className="text-sm">{s.label}</span>
                <span className="text-2xs leading-relaxed text-muted-foreground">{s.detail}</span>
              </DropdownMenuItem>
            </Fragment>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <StateDot state={cell.state} paused={held !== null} />
        <span className="text-sm font-medium">{cell.name}</span>
        {where && <span className="hidden text-xs text-muted-foreground sm:inline">{where}</span>}
        {held ? (
          <span className="rounded-sm bg-warning-soft px-1.5 text-2xs leading-[18px] text-warning">{pausedWords(held)}</span>
        ) : (
          <span className={`text-xs ${cell.state === "connected" ? "text-success" : "text-muted-foreground"}`}>
            {local ? "Running" : word}
          </span>
        )}
        {/* The controls keep to the right, wrapping under each other where the card is narrow (AFK-8465). */}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {held === null && local && (
            <span className="flex items-center gap-2">
              {/* Two halves, so where the unit can't fit beside its stepper the label breaks between them. */}
              <span className="text-2xs text-muted-foreground">
                <span className="whitespace-nowrap">Do sessions</span> <span className="whitespace-nowrap">at once</span>
              </span>
              <CapStepper size="menu" onShown={setDrawnCap} />
            </span>
          )}
          {held === null && !local && cell.queue && (
            // Under its Kubernetes placement (AFK-2627) the scheduler is the queue, so no budget.
            <span className="min-w-0 text-right text-2xs text-muted-foreground">
              <span className="whitespace-nowrap">
                Sessions: <b className="font-medium tabular-nums text-foreground">{cell.queue.running}</b> running ·
              </span>{" "}
              <span className="whitespace-nowrap">
                <b className="font-medium tabular-nums text-foreground">{cell.queue.waiting}</b> waiting
              </span>
            </span>
          )}
          {held === null && !local && !cell.queue && (
            <span
              className="whitespace-nowrap text-2xs text-muted-foreground"
              title={`Sessions running: ${cell.sessionsRunning} of a budget of ${cell.sessionBudget}`}
            >
              Sessions{" "}
              <b className="font-medium tabular-nums text-foreground">
                {cell.sessionsRunning}/{cell.sessionBudget}
              </b>
            </span>
          )}
          {pauseMenu}
          {held !== null && patch && (
            <Button size="sm" disabled={busy} data-usage="Resume a cell" onClick={() => void pause(null)}>
              <Play />
              Resume
            </Button>
          )}
          {!local && onForget && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    title={`More for ${cell.name}`}
                    aria-label={`More for ${cell.name}`}
                    data-usage="More for a cell"
                    className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                  />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onForget}>
                  <Trash2 />
                  Forget this cell
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </div>
      <PressRefusal line={failure} />
      {where && <span className="text-xs text-muted-foreground sm:hidden">{where}</span>}
      {held ? <PausedLines cell={cell} /> : <RunningLine cell={cell} cap={drawnCap} />}
      <div className="flex flex-wrap items-center gap-1.5">
        {!local && cell.chartVersion && (
          <span
            title={cell.current ? "The chart this hub sets" : `Upgrading to ${chart?.version ?? "the chart this hub sets"}`}
            className={`rounded-full border px-2 text-2xs leading-[18px] ${cell.current ? "border-border text-muted-foreground" : "border-warning text-warning"}`}
          >
            Chart {cell.chartVersion}
            {!cell.current && chart && ` → ${chart.version}`}
          </span>
        )}
        {cell.refused && (
          <span title={`The hub refuses this cell: ${cell.refused}.`} className="rounded-full border border-destructive px-2 text-2xs leading-[18px] text-destructive">
            Refused until it upgrades
          </span>
        )}
        {cell.fenceShort?.length > 0 && (
          <span
            title={`This cell's fence is older than the chart, so it has no ${cell.fenceShort.join(" and no ")}. A delivery of the cell's fence target updates it.`}
            className="rounded-full border border-warning px-2 text-2xs leading-[18px] text-warning"
          >
            Fence behind
          </span>
        )}
        {cell.gatewayBehind && (
          <span
            title={
              (cell.gatewayBehind.rejected?.length ?? 0) > 0
                ? "Envoy rejected a listener of this cell's gateway, so every request that listener carries fails until the gateway's orders change."
                : "This cell's gateway hasn't applied the orders this hub sent, so a revocation, an allow-list change or the kill switch hasn't reached it yet."
            }
            className="rounded-full border border-warning px-2 text-2xs leading-[18px] text-warning"
          >
            Gateway behind since {momentNearWords(cell.gatewayBehind.since)}
          </span>
        )}
        {cell.gatewayUnsynced && (
          <span
            title="This cell's gateway has applied the orders but can't sync credentials, so it refuses a credential new to it until an apply passes."
            className="rounded-full border border-warning px-2 text-2xs leading-[18px] text-warning"
          >
            Credentials not syncing since {momentNearWords(cell.gatewayUnsynced.since)}
          </span>
        )}
        {!local && cell.gatewayConfig && <GatewayConfigChip config={cell.gatewayConfig} />}
        {!local && cell.poolType && (
          <span className="rounded-full border border-border px-2 text-2xs leading-[18px] text-muted-foreground">{cell.poolType}</span>
        )}
        {!local && cell.architectures.length > 0 && (
          <span className="rounded-full border border-border px-2 text-2xs leading-[18px] text-muted-foreground">
            {cell.architectures.join(", ")}
          </span>
        )}
        <span className="ml-1 text-2xs text-muted-foreground">Serves:</span>
        {cell.clients.length === 0 ? (
          <span className="text-2xs text-muted-foreground">no client yet</span>
        ) : (
          cell.clients.map((c) => (
            // The chip keeps its look; below lg its link is 44pt around it (AFK-2089).
            <a
              key={c.id}
              href={`/c/${encodeURIComponent(c.slug)}`}
              className="group/chip -my-3 inline-flex min-h-11 min-w-11 items-center lg:my-0 lg:min-h-0 lg:min-w-0"
            >
              <span className="rounded-full border border-border bg-secondary px-2 text-2xs leading-[18px] text-foreground group-hover/chip:bg-muted">
                {c.name}
              </span>
            </a>
          ))
        )}
      </div>
      {cell.clusterLine && (
        <p className="text-xs text-muted-foreground">
          <span className="text-foreground">This cluster:</span> {cell.clusterLine}
        </p>
      )}
      {cell.gatewayBehind?.error && <p className="break-words text-xs text-warning">The gateway's last apply failed: {cell.gatewayBehind.error}</p>}
      {(cell.gatewayBehind?.rejected ?? []).map((r) => (
        <p key={`${r.replica} ${r.listener}`} className="break-words text-xs text-warning">
          Envoy rejected listener {r.listener} on {r.replica}: {r.reason}
        </p>
      ))}
      <GatewayCredentialLines unsynced={cell.gatewayUnsynced} trades={cell.gatewayTrades} />
      {!local &&
        (cell.unclaimed ?? []).map((u) => (
          <div key={u.clientId} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-sm bg-warning-soft px-2 py-1">
            <p className="min-w-0 flex-1 text-xs" title={u.namespaces.join(", ")}>
              <span className="text-warning">Unclaimed:</span> {u.name ?? `client ${u.clientId}`}&rsquo;s{" "}
              {u.namespaces.length} {u.namespaces.length === 1 ? "namespace is" : "namespaces are"} in this cell, but this hub
              hasn&rsquo;t assigned the client here or released it. They&rsquo;re kept until it&rsquo;s assigned here or you remove them.
            </p>
            {onDrain && (
              <Button size="sm" variant="outline" data-usage="Remove a cell's unclaimed namespaces" onClick={() => onDrain(u)}>
                Remove…
              </Button>
            )}
          </div>
        ))}
    </div>
  );
}

/**
 * Confirm draining what a cell holds unclaimed (AFK-3154): its namespaces go, with their volumes.
 * A release that fails, refused or never answered, leaves Remove pressable for a retry (AFK-3226).
 */
function DrainDialog({ cell, unclaimed, onClose, onDrain }: { cell: CellCard; unclaimed: CellUnclaimed; onClose: () => void; onDrain: () => Promise<Sent<unknown>> }) {
  const [busy, setBusy] = useState(false);
  // A refusal reads inside the dialog, and Remove can be pressed again (AFK-11246).
  const { failure, saying } = usePressFailure();
  const who = unclaimed.name ?? `client ${unclaimed.clientId}`;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            Remove {who}&rsquo;s namespaces from {cell.name}?
          </DialogTitle>
          <DialogDescription className="text-xs">
            The cell deletes {unclaimed.namespaces.join(", ")} at its next poll, with their volumes and everything running in them.
            This can&rsquo;t be undone. Assigning the client here again starts it empty.
          </DialogDescription>
        </DialogHeader>
        <PressRefusal line={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Keep them
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            focusableWhenDisabled
            onClick={() => {
              setBusy(true);
              void saying("Could not remove the namespaces", onDrain()).then(
                (res) => !res.ok && setBusy(false),
                () => setBusy(false),
              );
            }}
          >
            {busy ? "Removing…" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The gateway's credentials' lines: its sync refused (AFK-5918), and each
 * account whose Roles Anywhere trade it can't make (AFK-15210), none from a
 * hub before it.
 */
function GatewayCredentialLines({ unsynced, trades = [] }: { unsynced: CellCard["gatewayUnsynced"]; trades?: CellCard["gatewayTrades"] }) {
  return (
    <>
      {unsynced && <p className="break-words text-xs text-warning">The gateway's credentials aren't syncing: {unsynced.error}</p>}
      {trades.map((t) => (
        <p key={`${t.account} ${t.since}`} className="break-words text-xs text-warning">
          The gateway can&rsquo;t get AWS credentials for {t.account} since {momentNearWords(t.since)}: {t.why}
        </p>
      ))}
    </>
  );
}

/**
 * How big the cell's gateway config last rendered, against the 1 MiB its one
 * ConfigMap holds (AFK-1815): flagged from where the agent warns, and over
 * the limit it says the gateway is keeping its last config.
 */
function GatewayConfigChip({ config }: { config: CellGatewayConfig }) {
  const level = gatewayConfigLevel(config);
  const largest = `${config.largest} is the largest file, at ${kb(config.largestBytes)}`;
  const title =
    level === "over"
      ? `Too large to apply: Kubernetes takes ${kb(GATEWAY_CONFIG_LIMIT)} in one ConfigMap, so the gateway stays on the last config and no revocation, kill switch or credential reaches it until this shrinks. ${largest}.`
      : level === "near"
        ? `Near the ${kb(GATEWAY_CONFIG_LIMIT)} limit of one ConfigMap, flagged from ${kb(GATEWAY_CONFIG_WARN)}. Past it, the gateway stops taking changes. ${largest}.`
        : `Of the ${kb(GATEWAY_CONFIG_LIMIT)} limit of one ConfigMap. ${largest}.`;
  return (
    <span
      title={`${title} Rendered ${format(new Date(config.at), "d MMM, HH:mm")}.`}
      className={`whitespace-nowrap rounded-full border px-2 text-2xs leading-[18px] ${level === "ok" ? "border-border text-muted-foreground" : "border-warning text-warning"}`}
    >
      Gateway config {kb(config.bytes)}
      {level === "over" && " · too large"}
    </span>
  );
}

/** A running cell's line: what runs in it, against its ceiling where it has one, as the cap stepper beside it draws it where it draws one. */
function RunningLine({ cell, cap }: { cell: CellCard; cap: number | null }) {
  const n = cell.running.length;
  const of = cell.kind === "local" ? ` of ${cap ?? cell.sessionBudget}` : "";
  // Under its Kubernetes placement, the Dos whose pods wait for room, as the pods have them (AFK-6586).
  const w = cell.waiting.length;
  return (
    <p className="text-xs text-muted-foreground">
      <b className="font-medium tabular-nums text-foreground">{n}</b>
      {of} running{n > 0 ? `: ${refList(cell.running)}` : ""}
      {w > 0 && (
        <>
          {" · "}
          <b className="font-medium tabular-nums text-foreground">{w}</b> waiting for room: {refList(cell.waiting)}
        </>
      )}
      . Explorations, passes and the managers always start, whatever the ceiling.
    </p>
  );
}

/** A paused cell's lines: who paused it and when (or, since it joined, the probe before Resume), each Do on its way to rest, and what Resume does. */
function PausedLines({ cell }: { cell: CellCard }) {
  const pause = cell.pause!;
  const when = momentNearWords(pause.at);
  const what =
    pause.strength === "todos"
      ? "No new Do starts here, and the Dos running carry on until their todos close."
      : pause.strength === "turn"
        ? "No new Do starts here, and each Do pushes the branch and rests when the turn ends."
        : "No new Do starts here, and every Do was stopped and rested where it was.";
  const finishing = cell.running.filter((r) => !cell.rested.some((x) => x.ref === r));
  return (
    <div className="flex flex-col gap-1">
      {pause.sinceJoin ? (
        <p className="text-xs">
          Paused since it joined at {when}, until the fence is probed. Assign the cell&rsquo;s clients first, then run{" "}
          <code className="font-mono text-2xs">afk/deploy/cell/check.sh &lt;cell dir&gt; routes</code> from the
          installation repo, and press Resume once it ends in ✓. {what}
        </p>
      ) : (
        <p className="text-xs">
          {pause.by ? `${pause.by} paused it at ${when}.` : `Paused at ${when}.`} {what}
        </p>
      )}
      {(cell.rested.length > 0 || finishing.length > 0) && (
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {cell.rested.map((r) => (
            <li key={r.ref}>
              <RefText text={r.ref} /> rested at {momentNearWords(r.at)}
            </li>
          ))}
          {finishing.map((ref) => (
            <li key={ref}>
              <span className="font-mono text-2xs">{ref}</span>{" "}
              {pause.strength === "todos" ? "carrying on until the todo closes" : "finishing the turn"}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Resume{cell.kind === "local" ? ` puts the ceiling back to ${cell.sessionBudget}, and` : ""} the rested Dos
        come back first.
      </p>
    </div>
  );
}

/**
 * The Shares card (AFK-1188, drawn on design 0df70ed4): one weight per
 * client per cell, 0–10, set by an Admin. A full cell's Do slots go to its
 * clients in proportion to their weights; a share a client isn't using goes
 * to the others, and nothing running is stopped to even things out.
 */
export function SharesCard() {
  // Each cell's half is an Admin's at All clients alone (AFK-5740): anyone else reads the accounts' half, and a line for the cells'.
  const readsCells = useReadsAtAll("/api/cells");
  const accounts = useDetail<AccountSharesView>("/api/accounts/shares");
  return readsCells ? <SharesWithCells accounts={accounts} /> : (
    <Card id="shares" section="Shares" label="Shares">
      <SharesLead />
      <OnlyAdminAllSees what="each cell’s shares" />
      {accounts.data && <AccountShares view={accounts.data} onChanged={accounts.refresh} />}
      {accounts.failure !== null && <ReadFailed failure={accounts.failure} name={ACCOUNTS_SHARES} />}
    </Card>
  );
}

function SharesWithCells({ accounts }: { accounts: ReturnType<typeof useDetail<AccountSharesView>> }) {
  const { data, failure, missing, refresh } = useDetail<CellsView>("/api/cells");
  const cells = (data?.cells ?? []).filter((c) => c.shares.length > 0);
  // A sight the cells route refuses reads no cell's half, rather than Loading… for good.
  const cellsRead = data !== null || failure !== null || missing;
  const accountsRead = accounts.data !== null || accounts.failure !== null;
  // A half whose first read failed says so in the shared line, never as a half with no rows (AFK-9161).
  const failed = failure !== null || accounts.failure !== null;
  // It shows where either half has rows (AFK-7488): an account shared with a client is a row with no cell's.
  if (cellsRead && accountsRead && !failed && cells.length === 0 && !accounts.data?.accounts.length) return null;
  return (
    <Card id="shares" section="Shares" label="Shares">
      <SharesLead />
      {!cellsRead ? (
        <Loading />
      ) : failure !== null ? (
        <ReadFailed failure={failure} name="Each cell's shares" />
      ) : (
        cells.map((cell) => <CellShares key={cell.id} cell={cell} onChanged={refresh} />)
      )}
      {accounts.data && <AccountShares view={accounts.data} onChanged={accounts.refresh} />}
      {accounts.failure !== null && <ReadFailed failure={accounts.failure} name={ACCOUNTS_SHARES} />}
    </Card>
  );
}

/** What the shared line calls the accounts' half where its read fails (AFK-9161). */
const ACCOUNTS_SHARES = "Each account's shares";

function SharesLead() {
  return (
    <p className="text-xs text-muted-foreground">
      How each cell&rsquo;s Do sessions are split between clients when there is more work than room. A
      client&rsquo;s share is its weight against the others&rsquo;. A share a client isn&rsquo;t using goes to the
      others, and nothing running is stopped to even things out. A weight of 0 takes only spare room.
    </p>
  );
}

type AccountShareClient = { id: string; name: string; slug: string; weight: number; pool: boolean };
type AccountSharesView = {
  accounts: { id: string; name: string; provider: AccountProvider; clients: AccountShareClient[]; products: string[] }[];
  clients: { id: string; name: string; slug: string }[];
};

/**
 * Clients' weights over each account (AFK-1187, item 25), shaped like a
 * cell's: an account's room is money, so the client that has spent least
 * today for its weight starts first. A client that holds only a share
 * (AFK-7488) may run on the account through Runs on, and its Admins may add
 * it to their pools, but it splits none of the money: its weight is left out
 * of the pool holders' percentages, and taking it to 0 withdraws the grant.
 */
export function AccountShares({ view, onChanged }: { view: AccountSharesView; onChanged: () => Promise<unknown> }) {
  const send = useWrite("PUT", "/api/accounts/shares", { kind: "all" });
  // While a share is being written, its account's Share with a client reads Sharing… and locks.
  const [sharing, setSharing] = useState<string | null>(null);
  // A share afk refused, under its account's Share with a client (AFK-11245).
  const [refused, setRefused] = useState<{ accountId: string; line: string } | null>(null);
  const [drawn, onShown] = useDrawnWeights();
  if (view.accounts.length === 0) return null;
  const put = (accountId: string, clientId: string, weight: number) => send!({ body: { accountId, clientId, weight } });
  async function share(accountId: string, clientId: string) {
    setSharing(accountId);
    setRefused(null);
    try {
      const res = await put(accountId, clientId, 1);
      if (!res.ok) setRefused({ accountId, line: pressFailure("Couldn't share the account", res) });
      // Sharing… stands until the shares are read back with the client in them.
      else await onChanged();
    } finally {
      setSharing(null);
    }
  }
  return (
    <>
      <p className="text-xs text-muted-foreground">
        And each account: how its money is split between the clients whose pool picks it, and who it is shared with. A
        share lets a client&rsquo;s todos run on the account through Runs on, and lets that client&rsquo;s Admins add it
        to their pools. It puts the account in no pool.
      </p>
      {view.accounts.map((a) => {
        const total = a.clients.reduce((n, c) => n + (c.pool ? (drawn[`${a.id}:${c.id}`] ?? c.weight) : 0), 0);
        const left = view.clients.filter((c) => !a.clients.some((h) => h.id === c.id));
        return (
          <div key={a.id} className="flex flex-col">
            {/* At 375px the name takes a line of its own, so it isn't squeezed beside the column heads. */}
            <div className="flex flex-wrap items-center gap-x-3 pb-1.5">
              <span className="min-w-0 basis-full text-xs font-medium sm:flex-1 sm:basis-0">
                {a.name} · {PROVIDER_LABEL[a.provider]}
              </span>
              <span className="ml-auto w-24 text-right text-2xs text-muted-foreground">Share</span>
              <span className="w-28 text-right text-2xs text-muted-foreground">Weight</span>
            </div>
            {a.clients.length === 0 && (
              <p className="border-t border-border py-2 text-xs text-muted-foreground">{unheldWords(a.products)}</p>
            )}
            {a.clients.map((c) => (
              <ShareRow
                key={c.id}
                share={{ clientId: c.id, name: c.name, slug: c.slug, weight: c.weight, live: 0, queued: 0 }}
                total={total}
                onChanged={onChanged}
                onShown={(weight) => onShown(`${a.id}:${c.id}`, weight)}
                grant={c.pool ? undefined : a.name}
                save={send && ((weight) => put(a.id, c.id, weight))}
                what="Couldn't change the share"
              />
            ))}
            {send && left.length > 0 && (
              <div className="border-t border-border py-1">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={sharing === a.id}
                    render={<Button variant="link" size="sm" className="min-h-11 px-0 text-xs lg:min-h-7" />}
                  >
                    <Plus />
                    {sharing === a.id ? "Sharing…" : "Share with a client"}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-80">
                    <p className="px-2 py-1 text-2xs text-muted-foreground">
                      Clients this account isn&rsquo;t shared with
                      {a.provider === "kiro" && (
                        <>
                          <br />A Kiro seat runs only its holder&rsquo;s work. A share also lets the client&rsquo;s Admins add it to a pool.
                        </>
                      )}
                    </p>
                    {left.map((c) => (
                      <DropdownMenuItem key={c.id} onClick={() => void share(a.id, c.id)}>
                        {c.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <PressRefusal line={refused?.accountId === a.id ? refused.line : null} />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** What an account no client's pool holds or shares reads (AFK-7488): the products whose own pool holds it, where any do. */
export function unheldWords(products: string[]): string {
  if (products.length === 0) return "No pool holds it, and it isn’t shared with any client.";
  const names = products.map((p) => `${p}’s`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Only ${list} ${products.length === 1 ? "pool holds" : "pools hold"} it, and it isn’t shared with any client.`;
}

function CellShares({ cell, onChanged }: { cell: CellCard; onChanged: () => unknown }) {
  // An Admin's at All clients, as the route's need says: anyone else reads each weight with both presses disabled.
  const send = useWrite("PUT", `/api/cells/${encodeURIComponent(cell.id)}/shares`, { kind: "all" });
  const [drawn, onShown] = useDrawnWeights();
  const total = cell.shares.reduce((n, s) => n + (drawn[s.clientId] ?? s.weight), 0);
  const room = cell.kind === "local" ? `${cell.sessionBudget} Do ${cell.sessionBudget === 1 ? "session" : "sessions"}` : null;
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3 pb-1.5">
        <span className="min-w-0 flex-1 text-xs font-medium">
          {cell.name}
          {room && ` · ${room}`}
        </span>
        <span className="hidden w-52 text-right text-2xs text-muted-foreground sm:block">Now</span>
        <span className="w-24 text-right text-2xs text-muted-foreground">Share</span>
        <span className="w-28 text-right text-2xs text-muted-foreground">Weight</span>
      </div>
      {cell.shares.map((s) => (
        <ShareRow key={s.clientId} share={s} total={total} onChanged={onChanged} onShown={(weight) => onShown(s.clientId, weight)} save={send && ((weight) => send({ body: { clientId: s.clientId, weight } }))} what="Couldn't change the weight" now />
      ))}
    </div>
  );
}

/**
 * The weight each of a card's share rows draws, by key, so the Share column
 * is worked out from the weights as drawn, a pressed one included, rather
 * than from the weights afk last answered (AFK-11746). A row not yet heard
 * from counts at its stored weight.
 */
function useDrawnWeights(): [Record<string, number>, (key: string, weight: number) => void] {
  const [drawn, setDrawn] = useState<Record<string, number>>({});
  const onShown = useCallback(
    (key: string, weight: number) => setDrawn((d) => (d[key] === weight ? d : { ...d, [key]: weight })),
    [],
  );
  return [drawn, onShown];
}

/** What a client is doing in its cell now, as the Shares card says it. */
function nowWords(s: CellShareRow): string {
  if (s.live > 0) return `${s.live} live`;
  if (s.queued > 0) return "waiting for a slot";
  return s.weight > 0 ? "nothing to start, lent to the others" : "nothing to start";
}

function ShareRow({
  share,
  total,
  onChanged,
  onShown,
  save,
  what,
  grant,
  now = false,
}: {
  share: CellShareRow;
  /** The weights the rows beside it draw, this one's included, so every share moves with a press. */
  total: number;
  onChanged: () => unknown;
  /** Told the weight this row draws, before it paints, so the card's total follows a press (AFK-11746). */
  onShown?: (weight: number) => void;
  /** Where the weight is written: a cell's, or an account's (AFK-1187). Null for a sight that may not write it: the weight is drawn with both presses disabled. */
  save: ((weight: number) => Promise<Sent<unknown>>) | null;
  /** What a refusal's line leads with. */
  what: string;
  /** The account's name, where the client holds only a share of it (AFK-7488): a grant, not a split of money. */
  grant?: string;
  /** A cell's share, which says what the client runs there now. */
  now?: boolean;
}) {
  // A press afk only records (AFK-11245): drawn at once, and back to what afk holds on a refusal.
  const press = useRecordedPress(share.weight, save, what, onChanged);
  const weight = press.shown;
  useLayoutEffect(() => onShown?.(weight), [weight]);
  const readOnly = !save;
  const pct =
    grant !== undefined
      ? weight > 0
        ? "Runs on only"
        : "Not shared"
      : total > 0 && weight > 0
        ? `${Math.round((weight / total) * 100)}%`
        : "spare room only";
  const quiet = share.live === 0;
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-x-3 border-t border-border py-1">
      <a href={`/c/${encodeURIComponent(share.slug)}`} className="min-w-11 flex-1 truncate text-sm leading-11 hover:underline max-lg:-my-1 lg:min-w-0 lg:leading-5">
        {share.name}
      </a>
      {now && <span className={`hidden w-52 text-right text-xs sm:block ${quiet ? "text-muted-foreground" : ""}`}>{nowWords(share)}</span>}
      <span className="w-24 text-right text-xs tabular-nums">{pct}</span>
      <span className="flex w-28 justify-end">
        <span
          role="group"
          aria-label={`Weight for ${share.name}`}
          className="flex shrink-0 items-center overflow-hidden rounded-md border border-border"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={grant !== undefined && weight === 1 ? `Withdraw ${share.name}'s share of ${grant}` : `Lower ${share.name}'s weight`}
            className="rounded-none text-muted-foreground focus-visible:ring-inset"
            disabled={readOnly || weight <= 0}
            onClick={() => press.press(weight - 1)}
          >
            <Minus className="size-3" strokeWidth={2.5} />
          </Button>
          <span
            aria-live="polite"
            className="flex min-w-7 items-center justify-center self-stretch border-x border-border font-mono text-xs font-semibold tabular-nums"
          >
            {weight}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Raise ${share.name}'s weight`}
            className="rounded-none text-muted-foreground focus-visible:ring-inset"
            disabled={readOnly || weight >= 10}
            onClick={() => press.press(weight + 1)}
          >
            <Plus className="size-3" strokeWidth={2.5} />
          </Button>
        </span>
      </span>
      <PressRefusal line={press.failure} className="basis-full pb-1 text-right" />
    </div>
  );
}

function StateDot({ state, paused }: { state: CellCard["state"]; paused: boolean }) {
  const cls = paused
    ? "bg-warning"
    : state === "connected"
      ? "bg-success"
      : "border-[1.5px] border-muted-foreground/50 bg-transparent";
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${cls}`} />;
}

function AddCellDialog({ send, onClose }: { send: Sender; onClose: () => void }) {
  const [join, setJoin] = useState<{ token: string; command: string; expiresAt: string } | null>(null);
  // The domain the hub's wildcard for this cell is for (AFK-7716), named before the token is made.
  const [domain, setDomain] = useState("");
  const [making, setMaking] = useState(false);
  // A refused token reads inside the dialog, above its buttons (AFK-11246).
  const { failure, saying } = usePressFailure();
  const make = () => {
    setMaking(true);
    void saying(
      "Could not make a join token",
      send<{ token: string; command: string; expiresAt: string }>({ body: domain.trim() ? { wildcardDomain: domain.trim() } : {} }),
    ).then((res) => {
      setMaking(false);
      if (res.ok) setJoin(res.data);
    });
  };
  if (join) return <JoinTokenDialog join={join} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Add a cell</DialogTitle>
          <DialogDescription className="text-xs">
            Where this hub issues the cell&rsquo;s wildcard certificate by domain alone, name that domain here, and
            the hub hands the certificate to this cell once it joins. Leave it empty where the cell writes its own
            DNS.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="add-cell-domain" className="text-xs">
            Wildcard domain
          </Label>
          <Input
            id="add-cell-domain"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="e.g. cell.afk.example.com"
            className="font-mono"
            autoFocus
          />
        </div>
        <PressRefusal line={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={making} focusableWhenDisabled onClick={make}>
            {making ? "Making join token…" : "Make join token"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Add a cell once afk made the token: the join command to install the cell chart with, and Copy. */
function JoinTokenDialog({ join, onClose }: { join: { command: string; expiresAt: string }; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Add a cell</DialogTitle>
          <DialogDescription className="text-xs">
            Install the cell chart in the cell's cluster from afk's repo with this join token. The cell's agent trades it
            for a certificate, then dials this hub through the front door. The token works once, until{" "}
            {format(new Date(join.expiresAt), "HH:mm")}.
          </DialogDescription>
        </DialogHeader>
        <ScrollRegion
          as="pre"
          label="Join command"
          className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-background p-2.5 font-mono text-2xs"
        >
          {join.command}
        </ScrollRegion>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Done
          </Button>
          <Button onClick={() => void navigator.clipboard?.writeText(join.command).then(() => setCopied(true))}>
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Forgetting a cell; a failure reads inside it and leaves Forget pressable again, as the drain dialog does (AFK-3226). */
function ForgetDialog({ cell, onClose, onForget }: { cell: CellCard; onClose: () => void; onForget: () => Promise<Sent<unknown>> }) {
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Forget {cell.name}?</DialogTitle>
          <DialogDescription className="text-xs">
            The cell&rsquo;s token stops working now, and{" "}
            {cell.clients.length > 0 ? `${cell.clients.map((c) => c.name).join(", ")} ${cell.clients.length > 1 ? "are" : "is"}` : "any client in it is"}{" "}
            left in no cell. Joining it again takes a new token from Add a cell….
          </DialogDescription>
        </DialogHeader>
        <PressRefusal line={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Keep it
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            focusableWhenDisabled
            onClick={() => {
              setBusy(true);
              void saying("Could not forget the cell", onForget()).then(
                (res) => !res.ok && setBusy(false),
                () => setBusy(false),
              );
            }}
          >
            {busy ? "Forgetting…" : "Forget"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What a full copy is doing, as its line says it. */
const COPY_STATE: Record<FullCopyLine["state"], string> = {
  queued: "waiting for room",
  making: "being made",
  installing: "installing",
  ready: "ready",
  failed: "failed",
  ending: "ending",
};

/**
 * Full copies of afk (AFK-3161): a line for each, naming its todo, whether
 * its Do or its Verify holds it, how far it has got, its age, and about what
 * it has cost so far. Written, not drawn (AFK-3141's plan, decision 13).
 */
function FullCopies({ copies }: { copies: FullCopyLine[] }) {
  return (
    <div className="mt-1 border-t border-border pt-2.5">
      <h3 className="text-sm font-medium">Full copies · {copies.length}</h3>
      <p className="text-xs text-muted-foreground">Each runs afk&rsquo;s own install at one commit, in the sandbox, until its holder lands, rests or closes, or for 24 hours.</p>
      <ul className="mt-1 space-y-0.5 text-sm">
        {copies.map((c) => (
          <li key={`${c.ref}-${c.holder}`}>
            <RefText text={c.ref} /> · its {c.holder} · {COPY_STATE[c.state]}
            {c.hours !== null && (
              <>
                {" "}
                · {c.hours < 1 ? `${Math.round(c.hours * 60)} min` : `${c.hours.toFixed(1)} h`} · about £{c.cost.toFixed(2)} so far
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
