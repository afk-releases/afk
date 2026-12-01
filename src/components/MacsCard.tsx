"use client";

import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns/format";
import { Check, Copy, Ellipsis, LoaderCircle, Pause, Play, Trash2 } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import type { MacCard, MacCardClient, MacCardJob } from "@/lib/mac-service/coordinator";
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { Button } from "@/components/ui/button";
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
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import Loading from "./Loading";
import RefChip from "./RefChip";
import { ScrollRegion } from "./ScrollRegion";
import { useReadsAtAll, useWrite, type Sender } from "./useWrite";
import type { Sent } from "@/lib/write-gate";
import { readAfter, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * The Macs card (AFK-646), as AFK-630's canvas drew it on 9 Oct: the Mac
 * service's pool. Per Mac its state, its build and simulator slots taken of
 * total, its Xcodes and runtimes, the printers and tills on its network
 * (AFK-644), each with the client it serves (AFK-4143), what it is running
 * and what waits for it, each with its todo and its place in line. A
 * device's chip opens a menu that sets whose it is; `⋯` drains a Mac or forgets it;
 * *Add a Mac…* shows the one command that joins another.
 *
 * Read live: every poll an agent makes is a write, so the card follows the
 * pool as it changes, and a clock ticks the elapsed times between.
 */
export default function MacsCard() {
  // The Macs are an Admin's at All clients alone: anyone else is told so, and nothing is read (AFK-5740).
  if (!useReadsAtAll("/api/macs")) {
    return (
      <Card id="macs" section="Macs" label="Macs">
        <MacsLead />
        <OnlyAdminAllSees what="the Macs" />
      </Card>
    );
  }
  return <ReadMacs />;
}

function MacsLead() {
  return (
    <p className="text-xs text-muted-foreground">
      Builds, tests, simulators and the devices on a Mac's network run here. Sessions wait for a free slot; nothing else runs on a Mac.
    </p>
  );
}

function ReadMacs() {
  const { data, failure, refresh } = useDetail<{ macs: MacCard[]; clients?: MacCardClient[] }>("/api/macs");
  const [adding, setAdding] = useState(false);
  const [forgetting, setForgetting] = useState<MacCard | null>(null);
  // An Admin's at All clients, as the routes' needs say; each Mac's id is given at the press.
  const change = useWrite("PATCH", "/api/macs/mac", { kind: "all" });
  const forget = useWrite("DELETE", "/api/macs/mac", { kind: "all" });
  const makeCode = useWrite("POST", "/api/macs/join-codes", { kind: "all" });
  const now = useNow();
  const macs = data?.macs ?? [];
  return (
    <Card
      id="macs"
      section="Macs"
      label={data ? `Macs · ${macs.length}` : "Macs"}
      action={
        makeCode && (
          <Button size="sm" variant="outline" data-usage="Add a Mac" onClick={() => setAdding(true)}>
            Add a Mac…
          </Button>
        )
      }
    >
      <MacsLead />
      {!data ? (
        <Loading failure={failure} />
      ) : macs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No Macs yet. Add one to build, test and lease simulators.</p>
      ) : (
        macs.map((mac, i) => (
          <div key={mac.id} className={i > 0 ? "mt-1 border-t border-border pt-2.5" : ""}>
            <MacRow
              mac={mac}
              now={now}
              onDrain={
                change
                  ? (draining) => readAfter(change({ url: `/api/macs/${encodeURIComponent(mac.id)}`, body: { draining } }), refresh)
                  : undefined
              }
              onForget={forget ? () => setForgetting(mac) : undefined}
              clients={data.clients ?? []}
              onServe={
                change
                  ? (device, clientId) =>
                      readAfter(change({ url: `/api/macs/${encodeURIComponent(mac.id)}`, body: { device: { kind: device.kind, name: device.name }, clientId } }), refresh)
                  : undefined
              }
            />
          </div>
        ))
      )}
      {adding && makeCode && <AddMacDialog send={makeCode} onClose={() => setAdding(false)} />}
      {forgetting && forget && (
        <ForgetDialog
          mac={forgetting}
          onClose={() => setForgetting(null)}
          onForget={async () => {
            // Forgetting… stands until the card has read the Macs back (AFK-11246).
            const res = await readAfter(forget({ url: `/api/macs/${encodeURIComponent(forgetting.id)}` }), refresh);
            if (res.ok) setForgetting(null);
            return res;
          }}
        />
      )}
    </Card>
  );
}

/** A clock for the elapsed times, ticking every few seconds. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** "2m 14s" for a build under an hour; "34m", "<1m" and "1h 5m" otherwise. */
export function elapsed(ms: number, seconds: boolean): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (seconds) return m > 0 ? `${m}m ${s % 60}s` : `${s % 60}s`;
  return m > 0 ? `${m}m` : "<1m";
}

const STATE_WORD: Record<MacCard["state"], string> = { connected: "Connected", draining: "Draining", offline: "Offline" };

type NetworkDevice = MacCard["network"][number];

/** What a Mac is doing, beside its name: draining, offline since when, or connected. */
function macWord(mac: MacCard): string {
  const running = mac.running.length;
  if (mac.state === "draining") return running > 0 ? `Draining · finishes ${running}, takes no more` : "Draining · takes no more";
  if (mac.state !== "offline") return STATE_WORD.connected;
  return mac.lastSeenAt ? `Offline since ${format(new Date(mac.lastSeenAt), "HH:mm")}` : "Not connected yet";
}

function MacRow({
  mac,
  now,
  onDrain,
  onForget,
  clients,
  onServe,
}: {
  mac: MacCard;
  now: number;
  /** Absent, with onForget, where this reader may not change the Mac: its menu isn't drawn. Resolves to afk's answer, once the card has read it back. */
  onDrain?: (draining: boolean) => Promise<Sent<unknown>>;
  onForget?: () => void;
  clients: MacCardClient[];
  /** Absent where this reader may not set whose a device is: its chip draws no menu. */
  onServe?: (device: NetworkDevice, clientId: string | null) => Promise<Sent<unknown>>;
}) {
  // A refused Drain or Take work again reads on the Mac's row, the thing its menu acts on (AFK-11246).
  const { failure, saying } = usePressFailure();
  // The menu closes at the press, so the row says the act until afk answers, and its menu locks (AFK-4644).
  const [changing, setChanging] = useState<string | null>(null);
  async function drain(next: boolean) {
    if (!onDrain) return;
    setChanging(next ? "Draining…" : "Taking work again…");
    try {
      await saying("Could not change the Mac", onDrain(next));
    } finally {
      setChanging(null);
    }
  }
  const word = macWord(mac);
  const jobs = [...mac.running, ...mac.waiting];
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <StateDot state={mac.state} />
        <span className="text-sm font-medium">{mac.name}</span>
        {mac.model && <span className="hidden text-xs text-muted-foreground sm:inline">{mac.model}</span>}
        <span
          className={`text-xs ${mac.state === "connected" ? "text-success" : mac.state === "draining" ? "text-warning" : "text-muted-foreground"}`}
        >
          {changing ?? word}
        </span>
        {/* The meters and the ⋯ keep to the right, wrapping under each other where the card is narrow (AFK-8465). */}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          <Meter label="Builds" taken={mac.slots.builds.taken} total={mac.slots.builds.total} />
          <Meter label="Simulators" taken={mac.slots.sims.taken} total={mac.slots.sims.total} />
          {onDrain && onForget && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={`More for ${mac.name}`}
                  aria-label={`More for ${mac.name}`}
                  data-usage="More for a Mac"
                  disabled={changing !== null}
                  focusableWhenDisabled
                  className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                />
              }
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {mac.state === "draining" ? (
                <DropdownMenuItem onClick={() => void drain(false)}>
                  <Play />
                  Take work again
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onClick={() => void drain(true)}>
                  <Pause />
                  Drain
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onForget}>
                <Trash2 />
                Forget this Mac
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          )}
        </span>
      </div>
      <PressRefusal line={failure} />
      <div className="text-2xs text-muted-foreground" title="The kinds of work this Mac takes">
        {mac.roles.length > 0 ? `Holds: ${mac.roles.join(", ")}` : "Holds no role: it takes no work"}
        {mac.leaseUsers && " · simulators run as one-shot users"}
      </div>
      {(mac.unready ?? []).map((why) => (
        <div key={why} className="text-2xs text-warning" title="Work for this role goes to another Mac until it can run">
          Can&rsquo;t take work as a {why}
        </div>
      ))}
      {(mac.xcodes.length > 0 || mac.runtimes.length > 0 || mac.network.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {[...mac.xcodes, ...mac.runtimes].map((c) => (
            <span key={c} className="rounded-full border border-border px-2 text-2xs leading-[18px] text-muted-foreground">
              {c}
            </span>
          ))}
          {mac.network.length > 0 && (
            <>
              <span className="ml-1 text-2xs text-muted-foreground">On the network:</span>
              {mac.network.map((d) => (
                <DeviceChip key={`${d.kind}:${d.name}`} device={d} clients={clients} onServe={onServe} />
              ))}
            </>
          )}
        </div>
      )}
      {jobs.length > 0 && (
        <div role="list" aria-label={`Running and waiting on ${mac.name}`} className="divide-y divide-border rounded-md border border-border bg-background">
          {jobs.map((j) => (
            <JobRow key={j.id} job={j} now={now} />
          ))}
        </div>
      )}
    </div>
  );
}

/** "No client" where nobody has set one, or where the client it served has gone. */
function servesWord(device: NetworkDevice, clients: MacCardClient[]): string {
  return clients.find((c) => c.id === device.clientId)?.name ?? "No client";
}

/**
 * A printer or till on a Mac's network, with the client it serves (AFK-4143).
 * Where this reader may set it, the chip opens a menu of the clients and
 * *No client*, and says the change until afk answers.
 */
function DeviceChip({
  device,
  clients,
  onServe,
}: {
  device: NetworkDevice;
  clients: MacCardClient[];
  onServe?: (device: NetworkDevice, clientId: string | null) => Promise<Sent<unknown>>;
}) {
  const [setting, setSetting] = useState(false);
  // A refusal reads beside the chip (AFK-11246).
  const { failure, saying } = usePressFailure();
  const label = device.model && !device.name.toLowerCase().startsWith(device.model.toLowerCase()) ? `${device.name} · ${device.model}` : device.name;
  const serves = servesWord(device, clients);
  const noun = device.kind === "printer" ? "printer" : "till";
  const chip = "rounded-full border border-border bg-secondary px-2 text-2xs leading-[18px] text-foreground";
  const title = device.kind === "printer" ? "A printer on this Mac's network" : "A till paired with this Mac";
  if (!onServe) {
    return (
      <span title={title} className={chip}>
        {label} <span className="text-muted-foreground">· {serves}</span>
      </span>
    );
  }
  const current = clients.some((c) => c.id === device.clientId) ? device.clientId! : "";
  async function serve(value: string) {
    if (!onServe || value === current) return;
    setSetting(true);
    try {
      await saying(`Could not set whose ${device.name} is`, onServe(device, value || null));
    } finally {
      setSetting(false);
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <ButtonPrimitive
              title={title}
              aria-label={`Whose ${noun} ${device.name} is: ${serves}`}
              data-usage="Set whose a Mac's device is"
              disabled={setting}
              focusableWhenDisabled
              // The button's box is 44pt below `lg` and 24px from it, drawing nothing, and the pill
              // inside it keeps its look, hover, open menu and focus ring included (Q8, AFK-10157).
              className="group inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center outline-none data-disabled:opacity-60 lg:min-h-6 lg:min-w-6"
            />
          }
        >
          <span className={`${chip} group-hover:bg-muted group-focus-visible:ring-3 group-focus-visible:ring-ring/50 group-data-popup-open:bg-muted`}>
            {label} <span className="text-muted-foreground">· {setting ? "Setting…" : serves}</span>
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={current} onValueChange={(value) => void serve(String(value))}>
            <DropdownMenuLabel>The client it serves</DropdownMenuLabel>
            {clients.map((c) => (
              <DropdownMenuRadioItem key={c.id} value={c.id}>
                {c.name}
              </DropdownMenuRadioItem>
            ))}
            <DropdownMenuRadioItem value="">No client</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal line={failure} />
    </>
  );
}

function StateDot({ state }: { state: MacCard["state"] }) {
  const cls =
    state === "connected" ? "bg-success" : state === "draining" ? "bg-warning" : "border-[1.5px] border-muted-foreground/50 bg-transparent";
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${cls}`} />;
}

/** Slots taken of total, as segments and a count. */
function Meter({ label, taken, total }: { label: string; taken: number; total: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-2xs text-muted-foreground" title={`${label}: ${taken} of ${total} taken`}>
      {label}
      <span className="inline-flex gap-0.5" aria-hidden>
        {Array.from({ length: total }, (_, i) => (
          <i
            key={i}
            className={`block size-[9px] rounded-[2px] border ${i < taken ? "border-info bg-info" : "border-muted-foreground/40 bg-secondary"}`}
          />
        ))}
      </span>
      <b className="font-medium tabular-nums text-foreground">
        {taken}/{total}
      </b>
    </span>
  );
}

function JobRow({ job, now }: { job: MacCardJob; now: number }) {
  const since = now - Date.parse(job.since);
  const waiting = job.state === "queued";
  const leased = job.state === "leased";
  return (
    <div role="listitem" className="grid grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-2 px-2.5 py-1.5 text-xs">
      {waiting ? (
        <span aria-hidden className="block size-2.5 rounded-full border-[1.5px] border-dashed border-muted-foreground" />
      ) : leased ? (
        <span aria-hidden className="block size-2.5 rounded-[3px] border-[1.5px] border-success bg-success-soft" />
      ) : (
        <LoaderCircle aria-hidden className="size-3 animate-spin text-info" />
      )}
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="truncate text-foreground">{job.label}</span>
        {job.todoRef && <RefChip refId={job.todoRef} />}
        {waiting && job.line && <span className="text-2xs text-muted-foreground">{job.line}</span>}
      </span>
      <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
        {waiting ? `waiting ${elapsed(since, false)}` : leased ? `leased ${elapsed(since, false)}` : elapsed(since, true)}
      </span>
    </div>
  );
}

function AddMacDialog({ send, onClose }: { send: Sender; onClose: () => void }) {
  const [join, setJoin] = useState<{ command: string; expiresAt: string } | null>(null);
  /** Why the last ask for a code failed, in failureLine's words, until Try again asks once more. */
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const ask = useCallback(() => {
    setFailure(null);
    void send<{ command: string; expiresAt: string }>().then((res) => (res.ok ? setJoin(res.data) : setFailure(res.line)));
  }, [send]);
  useEffect(ask, [ask]);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Add a Mac</DialogTitle>
          <DialogDescription className="text-xs">
            Run this in a terminal on the Mac you are adding. It sets the Mac up for builds and simulators, and joins it to
            the pool. The code in it works once, until {join ? format(new Date(join.expiresAt), "HH:mm") : "…"}.
          </DialogDescription>
        </DialogHeader>
        {join ? (
          <ScrollRegion
            as="pre"
            label="Join command"
            className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-background p-2.5 font-mono text-2xs"
          >
            {join.command}
          </ScrollRegion>
        ) : failure !== null ? (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="text-sm text-muted-foreground">
              afk couldn&rsquo;t make a join code. {failure}
            </p>
            <Button variant="outline" size="sm" onClick={ask}>
              Try again
            </Button>
          </div>
        ) : (
          <Loading />
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Done
          </Button>
          <Button
            disabled={!join}
            onClick={() => {
              if (!join) return;
              void navigator.clipboard?.writeText(join.command).then(() => setCopied(true));
            }}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Forgetting a Mac; a failure reads inside it and leaves Forget pressable again (AFK-11246). */
function ForgetDialog({ mac, onClose, onForget }: { mac: MacCard; onClose: () => void; onForget: () => Promise<Sent<unknown>> }) {
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Forget {mac.name}?</DialogTitle>
          <DialogDescription className="text-xs">
            What it is running ends now, and it takes nothing more. Joining it again takes a new code from Add a Mac….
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
              void saying("Could not forget the Mac", onForget()).then(
                () => setBusy(false),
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
