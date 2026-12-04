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
 * *SIEM export* in Settings (AFK-1061): where this scope's record goes as
 * OpenTelemetry log records, and how that is going. At All clients it is
 * the records that belong to no client (and every client's, where the
 * installation serves one); at a client, that client's own. Off by default.
 * On a hub, turning it on or off or moving it to another endpoint waits for
 * a Guardrail approver other than the asker.
 */

interface SiemPayload {
  hub: boolean;
  on: boolean;
  endpoint: string | null;
  installation: string;
  header: string | null;
  hasCredential: boolean;
  waiting: number;
  oldestWaitingAt: string | null;
  behind: boolean;
  status: {
    sent: number;
    rejected: number;
    lost: number;
    lastSentAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    failingSince: string | null;
  };
  canEdit: boolean;
  held: { id: string; to: string | null; askedByName: string; mine: boolean } | null;
}

const ago = (iso: string) => formatDistanceToNowStrict(new Date(iso), { addSuffix: true });

export function SiemExportCard({ url, name, scopeLabel }: { url: string; name: string; scopeLabel: string }) {
  const { data, failure, refresh } = useDetail<SiemPayload>(url);
  const [endpoint, setEndpoint] = useState("");
  const [installation, setInstallation] = useState("");
  const [header, setHeader] = useState("");
  const [credential, setCredential] = useState("");
  const [confirm, setConfirm] = useState<"on" | "off" | "move" | null>(null);
  // The press whose write is out: Save reads Saving…, the dialog's press its own word, until afk answers.
  const [busy, setBusy] = useState<"save" | "dialog" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The scope's Admin, as the route's need says: a client's for a client's export, else at All clients.
  const client = /^\/api\/clients\/([^/]+)\//.exec(url)?.[1];
  const send = useWrite("POST", url, client ? { kind: "client", id: decodeURIComponent(client) } : { kind: "all" });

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
  const failing = !!status?.failingSince;
  return (
    <Card id="siem-export" section="SIEM export" label="SIEM export" action={data?.on ? <span className="rounded border border-border px-1.5 py-0.5 text-2xs text-muted-foreground">On</span> : undefined}>
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <p className="text-2xs leading-snug text-muted-foreground">
            Send {scopeLabel} to your SIEM as OpenTelemetry logs, over OTLP/HTTP to a collector you name: session events and tool calls, people&rsquo;s decisions,
            landings, deliveries, gateway requests{name === "All clients" ? " and sign-ins" : ""}, each redacted as a read of the record is. Records are taken as
            they&rsquo;re written and kept until the collector acknowledges them, so an outage loses nothing, and the collector never blocks the line.
            {data.hub ? " Turning it on or off, or moving it to another endpoint, needs approval from a Guardrail approver other than you." : ""}
          </p>
          {data.on && status && (
            <div className="flex flex-col gap-0.5 text-2xs">
              {failing || data.behind ? (
                <p className="flex items-start gap-1 text-warning">
                  <TriangleAlert className="mt-px size-3 shrink-0" />
                  <span>
                    {failing ? `Failing since ${ago(status.failingSince!)}: ${status.lastError}. ${data.waiting} records waiting. ` : ""}
                    {data.behind && data.oldestWaitingAt ? `Behind: the oldest waiting is from ${ago(data.oldestWaitingAt)}.` : ""}
                  </span>
                </p>
              ) : (
                <p className="text-muted-foreground">
                  {status.lastSentAt ? `Sending: last sent ${ago(status.lastSentAt)}` : "Nothing sent since afk started"}
                  {data.waiting ? ` · ${data.waiting} waiting` : ""}.
                </p>
              )}
              {(status.rejected > 0 || status.lost > 0) && (
                <p className="text-muted-foreground">
                  Since afk started: {status.sent} sent{status.rejected ? `, ${status.rejected} refused by the collector${status.lastError && !failing ? ` (${status.lastError})` : ""}` : ""}
                  {status.lost ? `, ${status.lost} events deleted by record retention before they went` : ""}.
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs sm:col-span-2">
              Collector endpoint
              <Input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://otel-collector.example.com:4318" disabled={!send || busy !== null || !!data.held} />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Installation name
              <Input value={installation} onChange={(e) => setInstallation(e.target.value)} placeholder="afk-production" disabled={!send || busy !== null || !!data.held} />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Credential header
              <Input value={header} onChange={(e) => setHeader(e.target.value)} placeholder="Authorization" disabled={!send || busy !== null || !!data.held} />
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
                  disabled={!send || busy !== null || !!data.held}
                />
              </label>
            )}
          </div>
          {send && !data.held && (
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
              {data.held.mine ? "You asked" : `${data.held.askedByName} asked`} to {data.held.to ? `send it to ${data.held.to}` : "turn it off"} · waiting for another Guardrail approver.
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
                <DialogTitle>{confirm === "off" ? "Turn the SIEM export off?" : confirm === "move" ? `Send the record to ${endpoint.trim()}?` : "Turn the SIEM export on?"}</DialogTitle>
                <DialogDescription>
                  {confirm === "off"
                    ? `Your SIEM gets nothing more from ${name === "All clients" ? "the record at All clients" : name}, and what is still waiting to go is dropped.`
                    : `${name === "All clients" ? "The record at All clients" : `${name}'s record`} goes to ${endpoint.trim()} from now on, redacted: what it did, who decided what, what landed and what was delivered.`}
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
                          ? "Send it there"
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
