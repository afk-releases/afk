"use client";

import { useEffect, useState } from "react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { TriangleAlert } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite } from "./useWrite";

/**
 * *Health metrics* in Settings at All clients (AFK-2223): where afk sends
 * its own figures as OpenTelemetry metrics, and how the last send went. Off
 * by default. On a hub, turning it on or off or moving it to another
 * endpoint waits for a Guardrail approver other than the asker.
 */

interface MetricsPayload {
  hub: boolean;
  on: boolean;
  endpoint: string | null;
  installation: string;
  header: string | null;
  hasCredential: boolean;
  status: {
    sends: number;
    lastSentAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    failingSince: string | null;
    refused: number;
    lastRefusal: string | null;
  };
  canEdit: boolean;
  held: { id: string; to: string | null; askedByName: string; mine: boolean } | null;
}

const URL_ = "/api/metrics-export";
const ago = (iso: string) => formatDistanceToNowStrict(new Date(iso), { addSuffix: true });

export function MetricsExportCard() {
  const { data, failure, refresh } = useDetail<MetricsPayload>(URL_);
  const send = useWrite("POST", URL_, { kind: "all" });
  const [endpoint, setEndpoint] = useState("");
  const [installation, setInstallation] = useState("");
  const [header, setHeader] = useState("");
  const [credential, setCredential] = useState("");
  const [confirm, setConfirm] = useState<"on" | "off" | "move" | null>(null);
  // The press whose write is out: Save reads Saving…, the dialog's press its own word, until afk answers.
  const [busy, setBusy] = useState<"save" | "dialog" | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setEndpoint(data.endpoint ?? "");
    setInstallation(data.installation);
    setHeader(data.header ?? "");
  }, [data?.endpoint, data?.installation, data?.header]); // eslint-disable-line react-hooks/exhaustive-deps

  async function write(off: boolean, from: "save" | "dialog") {
    if (!send) return;
    setBusy(from);
    setNote(null);
    const body = off
      ? { endpoint: null }
      : { endpoint, installation, header: header || null, ...(credential ? { credential } : header ? {} : { credential: null }) };
    const res = await send<{ error?: string; held?: unknown }>({ body });
    if (!res.ok) {
      setBusy(null);
      setConfirm(null);
      setNote(res.line);
      refresh();
      return;
    }
    // The act's word stands until the setting is read back; a failure lifted it at once, above.
    await refresh();
    setBusy(null);
    setConfirm(null);
    setCredential("");
    if (res.data.held) setNote("Asked. Nothing changes until another Guardrail approver approves it in their Inbox.");
  }

  function save() {
    if (!data) return;
    const moves = (data.endpoint ?? "") !== endpoint.trim();
    if (!data.on) setConfirm("on");
    else if (moves) setConfirm("move");
    else void write(false, "save");
  }

  const status = data?.status;
  const canEdit = !!data?.canEdit && !!send;
  const failing = !!status?.failingSince;
  return (
    <Card id="health-metrics" section="Health metrics" label="Health metrics" action={data?.on ? <span className="rounded border border-border px-1.5 py-0.5 text-2xs text-muted-foreground">On</span> : undefined}>
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <p className="text-2xs leading-snug text-muted-foreground">
            Send afk&rsquo;s own health to your monitoring as OpenTelemetry metrics, once a minute, over OTLP/HTTP to a collector you name: which server leads,
            sessions and the queue, clocks, landings, deliveries, cells, SIEM sinks, spend, the kill switch, routes, the store and OpenBao. They name no client,
            product, todo, session or person. If the collector misses a minute, the next one includes it, and nothing else depends on it.
            {data.hub ? " Turning it on or off, or moving it to another endpoint, needs a Guardrail approver other than you." : ""}
          </p>
          {data.on && status && (
            <div className="flex flex-col gap-0.5 text-2xs">
              {failing ? (
                <p className="flex items-start gap-1 text-warning">
                  <TriangleAlert className="mt-px size-3 shrink-0" />
                  <span>
                    Failing since {ago(status.failingSince!)}: {status.lastError}
                  </span>
                </p>
              ) : (
                <p className="text-muted-foreground">{status.lastSentAt ? `Sending: last sent ${ago(status.lastSentAt)}.` : "Nothing sent since afk started."}</p>
              )}
              {status.refused > 0 && (
                <p className="text-muted-foreground">
                  Since afk started, {status.refused} {status.refused === 1 ? "figure was" : "figures were"} held back for carrying what a metric may not{status.lastRefusal ? ` (${status.lastRefusal})` : ""}.
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs sm:col-span-2">
              Collector endpoint
              <Input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://otel-collector.example.com:4318" disabled={!canEdit || busy !== null || !!data.held} />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Installation name
              <Input value={installation} onChange={(e) => setInstallation(e.target.value)} placeholder="afk-production" disabled={!canEdit || busy !== null || !!data.held} />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Credential header
              <Input value={header} onChange={(e) => setHeader(e.target.value)} placeholder="Authorization" disabled={!canEdit || busy !== null || !!data.held} />
            </label>
            {header && (
              <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                Credential
                <Input
                  type="password"
                  autoComplete="off"
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                  placeholder={data.hasCredential ? "Held. Type to replace it." : "Bearer …"}
                  disabled={!canEdit || busy !== null || !!data.held}
                />
              </label>
            )}
          </div>
          {canEdit && !data.held && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={save} disabled={busy !== null || !endpoint.trim()} focusableWhenDisabled>
                {busy === "save" ? "Saving…" : data.on ? "Save" : "Turn on"}
              </Button>
              {data.on && (
                <Button size="sm" variant="outline" onClick={() => setConfirm("off")} disabled={busy !== null}>
                  Turn off
                </Button>
              )}
            </div>
          )}
          {data.held && (
            <p className="text-2xs text-muted-foreground">
              {data.held.mine ? "You asked" : `${data.held.askedByName} asked`} to {data.held.to ? `send them to ${data.held.to}` : "turn them off"} · waiting for another Guardrail approver.
            </p>
          )}
          {note && <p className="text-2xs text-muted-foreground">{note}</p>}
        </>
      )}
      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent>
          {confirm && (
            <>
              <DialogHeader>
                <DialogTitle>{confirm === "off" ? "Turn the health metrics off?" : confirm === "move" ? `Send the health metrics to ${endpoint.trim()}?` : "Turn the health metrics on?"}</DialogTitle>
                <DialogDescription>
                  {confirm === "off"
                    ? "Your monitoring gets nothing more from afk: no leader, clocks, cells, spend or routes."
                    : `afk's health figures go to ${endpoint.trim()} once a minute from now on. They name no client, product, todo, session or person.`}
                </DialogDescription>
              </DialogHeader>
              {data?.hub && <p className="text-sm text-muted-foreground">This needs a Guardrail approver other than you, and nothing changes until one approves.</p>}
              <DialogFooter>
                <Button variant="outline" onClick={() => setConfirm(null)} disabled={busy !== null}>
                  Cancel
                </Button>
                <Button onClick={() => void write(confirm === "off", "dialog")} disabled={busy !== null} focusableWhenDisabled>
                  {busy === "dialog"
                    ? data?.hub
                      ? "Asking…"
                      : confirm === "off"
                        ? "Turning off…"
                        : confirm === "move"
                          ? "Sending…"
                          : "Turning on…"
                    : data?.hub
                      ? "Ask the Guardrail approvers"
                      : confirm === "off"
                        ? "Turn off"
                        : confirm === "move"
                          ? "Send them there"
                          : "Turn on"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
