"use client";

import { useEffect, useRef, useState } from "react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { Check, Copy, Ellipsis, ExternalLink, Pencil } from "lucide-react";
import { pressFailure, useDetail } from "@/lib/client-data";
import { useReadsAtAll, useWrite, type Sender } from "./useWrite";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { useMinuteTick } from "./windowed";
import { FixtureWriterSection, GitHubAppRow, ReaderAppSection } from "./GitHubApps";

/** What `/api/vercel/integration` answers: never the integration's client id or secret. */
type VercelView = {
  integration: { slug: string; url: string } | null;
  /** What registering it takes, Vercel's Integrations Console among it: the route's, so this card imports no server module. */
  register: { slug: string; redirectUrl: string; scopes: string[]; console: string };
  teams: { slug: string; clientId: string; client: string; projects: number }[];
  error: string | null;
  /** A read of Vercel runs behind this answer (AFK-7830): the card looks again until one shows none. */
  reading?: boolean;
  /** When the oldest team was last read, ISO, and when that reading passes the five minutes it holds. */
  readAt?: string | null;
  staleAt?: string | null;
};

/**
 * All clients › Settings › *Apps and integrations* (AFK-9817, AFK-9812;
 * `all-connections.html`, `reg-github.html`, `reg-reader-fixture.html`,
 * `reg-vercel.html`), before Connections: what afk signs in with, registered
 * here once per installation of afk. afk's GitHub App, the reader App and
 * the fixture writer App come first (`GitHubApps.tsx`), each with its
 * installations and the client that holds each, then afk's integration on
 * Vercel (AFK-6275). Registering the integration is a person's act in
 * Vercel's Integrations Console, from the steps *Add on Vercel* gives; afk
 * keeps its client id and secret and never shows them again. Each client's
 * team installs it from that client's Connections, and the row lists the
 * teams with the client each serves and the projects afk last read. Coming
 * back to this tab reads GitHub and Vercel again.
 */
export default function AppsAndIntegrationsCard() {
  // What afk signs in with is an Admin's at All clients alone: anyone else is told so, and nothing is read (AFK-5740).
  if (!useReadsAtAll("/api/vercel/integration")) {
    return (
      <Card id="apps-and-integrations" label="Apps and integrations">
        <AppsLead />
        <OnlyAdminAllSees what="afk’s Apps and integrations" />
      </Card>
    );
  }
  return (
    <Card id="apps-and-integrations" label="Apps and integrations">
      <AppsLead />
      <div className="flex flex-col gap-3 divide-border [&>*+*]:border-t [&>*+*]:pt-3">
        <GitHubAppRow />
        <ReaderAppSection />
      </div>
      <FixtureWriterSection />
      <div className="border-t border-border pt-3">
        <ReadVercel />
      </div>
    </Card>
  );
}

function AppsLead() {
  return (
    <p className="text-xs text-muted-foreground">
      The Apps and the integration afk signs in to GitHub and Vercel with. Each installation belongs to one client, which uses it from its own Settings.
    </p>
  );
}

/** A row's head on the model-account row: its name, then how afk signs in, at the right. */
function RowHead({ children, menu }: { children: React.ReactNode; menu?: React.ReactNode }) {
  return (
    <div className="flex min-h-7 items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2.5">
        <span className="min-w-0 break-words text-sm">{children}</span>
        <span className="text-xs text-muted-foreground sm:ml-auto sm:shrink-0">afk&rsquo;s Vercel integration</span>
      </div>
      {menu}
    </div>
  );
}

function ReadVercel() {
  const { data, setData, failure } = useDetail<VercelView>("/api/vercel/integration", { pollMs: null });
  const [adding, setAdding] = useState(false);
  const send = useWrite("POST", "/api/vercel/integration", { kind: "all" });

  useEffect(() => {
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      const res = await fetch("/api/vercel/integration?fresh=1").catch(() => null);
      if (res?.ok) setData(await res.json());
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [setData]);

  // A plain look answers at once with the projects afk last read and reads
  // Vercel behind its answer (AFK-7830). While an answer says that read is
  // in flight, the card looks again plainly every 1.5 s, for 30 s at most,
  // so the new projects show once it lands.
  const readingSince = useRef<number | null>(null);
  useEffect(() => {
    if (!data?.reading) {
      readingSince.current = null;
      return;
    }
    readingSince.current ??= Date.now();
    if (Date.now() - readingSince.current > 30_000) return;
    const t = setTimeout(async () => {
      const res = await fetch("/api/vercel/integration").catch(() => null);
      if (res?.ok) setData(await res.json());
    }, 1_500);
    return () => clearTimeout(t);
  }, [data, setData]);

  return (
    <>
      {!data ? (
        <Loading failure={failure} />
      ) : !data.integration ? (
        <div className="flex flex-col gap-0.5">
          <div className="flex min-h-7 items-center gap-2">
            <span className="min-w-0 flex-1 text-sm">No Vercel integration yet</span>
            <span className="hidden text-xs text-muted-foreground sm:inline">afk&rsquo;s Vercel integration</span>
            {send && (
              <Button size="sm" onClick={() => setAdding(true)}>
                Add on Vercel
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">afk delivers to Vercel as an integration you register here. Each client&rsquo;s team then installs it from the client&rsquo;s Settings.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-0.5">
          <RowHead
            menu={
              send && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title={`More for ${data.integration.slug}`}
                        aria-label={`More for ${data.integration.slug}`}
                        className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                      />
                    }
                  >
                    <Ellipsis />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => setAdding(true)}>
                      <Pencil />
                      Change…
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            }
          >
            <a href={data.integration.url} target="_blank" rel="noreferrer" className="-my-2.5 inline-flex min-h-11 w-fit items-center gap-1 underline-offset-2 hover:underline lg:my-0 lg:min-h-0">
              {data.integration.slug} <ExternalLink className="size-3" aria-hidden />
            </a>
          </RowHead>
          {data.teams.length === 0 ? (
            <p className="text-xs text-muted-foreground">No Vercel team has installed it yet. A client&apos;s Settings connects one.</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Delivers to Vercel. Installed by {data.teams.length === 1 ? "1 team" : `${data.teams.length} teams`}:
              </p>
              <div className="my-0.5 flex flex-col">
                {data.teams.map((t) => (
                  <div key={t.slug} className="ml-0.5 flex min-h-7 flex-wrap items-center gap-x-3 border-l border-border py-1 pl-3 text-xs">
                    <span className="min-w-0 flex-1 font-mono text-2xs [overflow-wrap:anywhere]">{t.slug}</span>
                    <span className="text-muted-foreground">{t.projects === 1 ? "1 project" : `${t.projects} projects`}</span>
                    <span>{t.client}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {data?.integration && data.teams.length > 0 && <ReadingAge readAt={data.readAt} staleAt={data.staleAt} />}
      {data?.error && <p className="text-xs text-destructive">{data.error}</p>}
      {adding && data && send && (
        <AddVercelDialog
          register={data.register}
          send={send}
          onClose={() => setAdding(false)}
          onSaved={(next) => {
            setData(next);
            setAdding(false);
          }}
        />
      )}
    </>
  );
}

/**
 * The reading's age, once it is past the five minutes it holds (AFK-7830):
 * the card draws the projects afk last read, and this says how old the
 * oldest team's reading is, on the page's own clock.
 */
function ReadingAge({ readAt, staleAt }: { readAt: string | null | undefined; staleAt: string | null | undefined }) {
  useMinuteTick();
  if (!readAt || !staleAt || Date.now() < Date.parse(staleAt)) return null;
  return <p className="text-xs text-muted-foreground">Read from Vercel {formatDistanceToNowStrict(new Date(readAt), { addSuffix: true })}</p>;
}

/** One value to copy into Vercel's Integrations Console, with its own Copy. */
function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="text-muted-foreground">{label}: </span>
        {value}
      </span>
      <Button
        variant="ghost"
        size="xs"
        aria-label={`${copied ? "Copied" : "Copy"} ${label}`}
        onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true))}
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function AddVercelDialog({ register, send, onClose, onSaved }: { register: VercelView["register"]; send: Sender; onClose: () => void; onSaved: (next: VercelView) => void }) {
  const [slug, setSlug] = useState(register.slug);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await send<VercelView & { error?: string }>({ body: { slug: slug.trim(), clientId: clientId.trim(), clientSecret: clientSecret.trim() } });
      if (res.ok) return onSaved(res.data);
      // A door's 504 may still save it, so nothing calls it failed (AFK-4706).
      setError(pressFailure("Couldn't save the integration", res));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Add afk&apos;s Vercel integration</DialogTitle>
          <DialogDescription className="text-xs">
            Open Vercel&apos;s Integrations Console, create an integration, and give it the name and URL slug, redirect URL and scopes below. Then paste
            back the URL slug it took, the Client ID and the Client secret. afk keeps the secret and never shows it again.
          </DialogDescription>
        </DialogHeader>
        <a
          href={register.console}
          target="_blank"
          rel="noreferrer"
          className="-my-2.5 inline-flex min-h-11 w-fit items-center gap-1 text-xs underline-offset-2 hover:underline lg:my-0 lg:min-h-0"
        >
          Vercel&apos;s Integrations Console <ExternalLink className="size-3" aria-hidden />
        </a>
        <div className="flex flex-col gap-1 rounded-md border border-border bg-background p-2.5 font-mono text-2xs">
          <CopyRow label="Name and URL slug" value={register.slug} />
          <CopyRow label="Redirect URL" value={register.redirectUrl} />
          {register.scopes.map((scope) => (
            <CopyRow key={scope} label="Scope" value={scope} />
          ))}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="vercel-slug" className="text-xs">
            URL slug
          </Label>
          <Input id="vercel-slug" value={slug} maxLength={64} spellCheck={false} autoComplete="off" onChange={(e) => setSlug(e.target.value)} placeholder="URL slug" className="font-mono" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="vercel-client-id" className="text-xs">
            Client ID
          </Label>
          <Input id="vercel-client-id" value={clientId} spellCheck={false} autoComplete="off" onChange={(e) => setClientId(e.target.value)} placeholder="Client ID" className="font-mono" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="vercel-client-secret" className="text-xs">
            Client secret
          </Label>
          <Input
            id="vercel-client-secret"
            type="password"
            value={clientSecret}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder="Client secret"
            className="font-mono"
          />
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving || !slug.trim() || !clientId.trim() || !clientSecret.trim()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
