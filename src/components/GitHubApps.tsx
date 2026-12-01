"use client";

import { useEffect, useRef, useState } from "react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { Ellipsis, ExternalLink } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import Loading from "./Loading";
import { CheckLine } from "./ConnectionFields";
import { useWrite, type Sender, type Sent } from "./useWrite";
import { useMinuteTick } from "./windowed";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * afk's three GitHub Apps under All clients › *Apps and integrations*
 * (AFK-9812, `reg-github.html`, `reg-reader-fixture.html`): afk's GitHub
 * App, which lands and imports; the reader App (AFK-2650); and the fixture
 * writer App (AFK-9602). Each is a row on the model-account row, its link
 * on the left and which App it is on the right, then one indented row per
 * installation with its owner, how many repos it reaches and the client that
 * holds it. Making an App is a person's own act on GitHub, in this browser;
 * afk keeps the key it hands back and never shows it. An installation of
 * afk's GitHub App no client holds reads *Not claimed yet*, with *Give to a
 * client…*.
 */

/** An installation of afk's GitHub App, as `GET /api/git-of-record` lists it. */
type Owner = {
  owner: string;
  installed: boolean;
  id?: number;
  selection?: string;
  repos?: number;
  /** Each `owner/repo` it reaches, where a product names the owner. */
  names?: string[];
  /** Installed where no product names the owner (AFK-8605): no count. */
  named?: boolean;
  client?: { id: string; name: string } | null;
};

type AppView = {
  app: { name: string; slug: string; htmlUrl: string } | null;
  installUrl: string | null;
  /** Whether a client's Admin claims an installation through GitHub's checked flow. */
  checksInstalls?: boolean;
  owners: Owner[];
  clients?: { id: string; name: string }[];
  error: string | null;
  refreshing?: boolean;
  readAt?: string | null;
};

/** How long the server's reading of GitHub holds before it reads again (`READING_HOLD_MS`). */
const READING_HOLD_MS = 5 * 60_000;

/**
 * The reading's age, once it is past the five minutes it holds (AFK-5336):
 * while GitHub keeps failing, the row still draws the last reading, and this
 * says how old it is, on the page's own clock.
 */
export function ReadingAge({ readAt }: { readAt: string | null | undefined }) {
  useMinuteTick();
  if (!readAt) return null;
  const at = new Date(readAt);
  if (Date.now() - at.getTime() <= READING_HOLD_MS) return null;
  return <p className="text-xs text-muted-foreground">Read from GitHub {formatDistanceToNowStrict(at, { addSuffix: true })}</p>;
}

/** An App's manifest as afk prepares it, with where GitHub's flow takes it. */
type Manifest = { action: string; manifest: string };

/**
 * Post an App's prepared manifest as the form GitHub's flow takes, from this
 * browser. False where it couldn't be prepared: that failure reads beside
 * the Create, or inside the dialog that holds it, through the press's own
 * `saying` (AFK-11246). Each Create sends the manifest's write itself, so
 * its press reads Creating… while it is out.
 */
function createApp(res: Sent<Manifest>): boolean {
  if (!res.ok) return false;
  postManifest(res.data.action, res.data.manifest);
  return true;
}

/** Post the manifest GitHub's flow takes as a form, from this browser. */
function postManifest(action: string, manifest: string) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifest;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

const LINK = "-my-2.5 inline-flex min-h-11 w-fit items-center gap-1 text-sm underline-offset-2 hover:underline lg:my-0 lg:min-h-0";

/** A row's head on the model-account row: its name, then which App it is, at the right, then its ⋯ where it has one. */
function AppHead({ kind, children, menu }: { kind: string; children: React.ReactNode; menu?: React.ReactNode }) {
  return (
    <div className="flex min-h-7 items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2.5">
        <span className="flex min-w-0 flex-wrap items-center gap-x-4 text-sm break-words">{children}</span>
        <span className="text-xs text-muted-foreground sm:ml-auto sm:shrink-0">{kind}</span>
      </div>
      {menu}
    </div>
  );
}

/** ⋯ on an App's row, holding *Install on GitHub* once an installation stands (AFK-9778's answer to AFK-9812). */
function InstallMenu({ name, installUrl }: { name: string; installUrl: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${name}`}
            aria-label={`More for ${name}`}
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem render={<a href={installUrl} target="_blank" rel="noreferrer" />}>
          <ExternalLink />
          Install on GitHub
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One installation, indented under its App: its owner, how many repos it reaches, and whose it is. */
function InstallationRow({ owner, reach, children }: { owner: string; reach: string; children: React.ReactNode }) {
  return (
    <div className="ml-0.5 flex min-h-7 flex-wrap items-center gap-x-3 border-l border-border py-1 pl-3 text-xs">
      <span className="min-w-0 flex-1 font-mono text-2xs [overflow-wrap:anywhere]">{owner}</span>
      <span className="text-muted-foreground">{reach}</span>
      <span className="flex items-center gap-x-2.5">{children}</span>
    </div>
  );
}

const repoCount = (o: Pick<Owner, "selection" | "repos" | "named">) =>
  o.selection === "all" ? "all repos" : o.named === false || o.repos === undefined ? "chosen repos" : o.repos === 1 ? "1 repo" : `${o.repos} repos`;

/** afk's GitHub App's row: made or not, and each installation with the client that holds it. */
export function GitHubAppRow() {
  const { data, setData, failure, refresh } = useDetail<AppView>("/api/git-of-record", { pollMs: null });
  const give = useWrite("POST", "/api/git-of-record/github/give", { kind: "all" });
  const manifest = useWrite("POST", "/api/git-of-record/github/manifest", { kind: "all" });
  const [busy, setBusy] = useState(false);
  const { failure: createFailed, saying } = usePressFailure();
  const [giving, setGiving] = useState<Owner | null>(null);

  // Installing happens on GitHub, in another tab. Coming back to this one
  // asks the server to read GitHub again (AFK-5336), answered at once from
  // the reading it holds. While an answer says a reading is in flight, the
  // row looks again every 1.5 s, for 30 s at most, so a new installation
  // shows once that reading lands.
  const refreshingSince = useRef<number | null>(null);
  useEffect(() => {
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      refreshingSince.current = Date.now();
      const res = await fetch("/api/git-of-record?refresh=1").catch(() => null);
      if (res?.ok) setData(await res.json());
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [setData]);
  useEffect(() => {
    if (!data?.refreshing) {
      refreshingSince.current = null;
      return;
    }
    refreshingSince.current ??= Date.now();
    if (Date.now() - refreshingSince.current > 30_000) return;
    const t = setTimeout(async () => {
      const res = await fetch("/api/git-of-record").catch(() => null);
      if (res?.ok) setData(await res.json());
    }, 1_500);
    return () => clearTimeout(t);
  }, [data, setData]);

  async function create() {
    if (!manifest) return;
    setBusy(true);
    // GitHub's manifest flow takes a form post, not a fetch.
    const res = await saying("Could not prepare the App's manifest", manifest<Manifest>({ body: { origin: window.location.origin } }));
    if (!createApp(res)) setBusy(false);
  }

  if (!data) return <Loading failure={failure} />;
  const installed = data.owners.filter((o) => o.installed);
  return (
    <div className="flex flex-col gap-0.5">
      {!data.app ? (
        <>
          <AppHead
            kind="afk’s GitHub App"
            menu={
              manifest && (
                <Button size="sm" disabled={busy} focusableWhenDisabled onClick={create}>
                  {busy ? "Creating…" : "Create on GitHub"}
                </Button>
              )
            }
          >
            No GitHub App yet
          </AppHead>
          <PressRefusal line={createFailed} />
          <p className="text-xs text-muted-foreground">afk lands and imports on GitHub as an App you make here. It asks to write code and read metadata, and nothing else.</p>
        </>
      ) : (
        <>
          <AppHead kind="afk’s GitHub App" menu={installed.length > 0 && data.installUrl ? <InstallMenu name={data.app.name} installUrl={data.installUrl} /> : undefined}>
            <a href={data.app.htmlUrl} target="_blank" rel="noreferrer" className={LINK}>
              {data.app.name} <ExternalLink className="size-3" aria-hidden />
            </a>
            {installed.length === 0 && data.installUrl && (
              <a href={data.installUrl} target="_blank" rel="noreferrer" className={`${LINK} text-primary`}>
                Install on GitHub <ExternalLink className="size-3" aria-hidden />
              </a>
            )}
          </AppHead>
          {installed.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Install it on an owner, with access to each repo a client will land or import, then give the installation to that client.
              {data.checksInstalls ? " A client’s Admin can also install it from the client’s Settings." : ""}
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Lands, imports and publishes. Installed on {installed.length === 1 ? "1 owner" : `${installed.length} owners`}:
              </p>
              <div className="my-0.5 flex flex-col">
                {installed.map((o) => (
                  <InstallationRow key={o.owner} owner={o.owner} reach={repoCount(o)}>
                    {o.client ? (
                      <span>{o.client.name}</span>
                    ) : (
                      <>
                        <span className="text-warning">Not claimed yet</span>
                        {give && o.id !== undefined && (
                          <Button size="sm" variant="link" className="px-0 text-xs" onClick={() => setGiving(o)}>
                            Give to a client…
                          </Button>
                        )}
                      </>
                    )}
                  </InstallationRow>
                ))}
              </div>
            </>
          )}
        </>
      )}
      {data.error && <p className="text-xs text-destructive">{data.error}</p>}
      {data.app && <ReadingAge readAt={data.readAt} />}
      {giving && give && (
        <GiveDialog owner={giving} clients={data.clients ?? []} send={give} onClose={() => setGiving(null)} onDone={async () => (await refresh(), setGiving(null))} />
      )}
    </div>
  );
}

/** *Give to a client…* on an installation no client holds (`all-give.html`). */
function GiveDialog({ owner: o, clients, send, onClose, onDone }: { owner: Owner; clients: { id: string; name: string }[]; send: Sender; onClose: () => void; onDone: () => Promise<unknown> }) {
  const [clientId, setClientId] = useState(clients[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = Object.fromEntries(clients.map((k) => [k.id, k.name]));
  const chosen = items[clientId];
  const access = o.selection === "all" ? "access to all its repos" : o.repos !== undefined && o.named !== false ? `access to ${o.repos === 1 ? "1 repo" : `${o.repos} repos`}` : "access to the repos it was given";
  async function go() {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>({ body: { installationId: o.id, clientId } });
    // Giving… stands until the row has read the installation back.
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onDone();
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Give {o.owner} to a client</DialogTitle>
          <DialogDescription className="text-xs">
            afk&rsquo;s GitHub App is installed on {o.owner}, with {access}. The client you give it to is the only one afk lands, imports or publishes for under {o.owner}, and that client&rsquo;s Admins use it
            from Settings.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <span id={`give-${o.owner}`} className="text-xs text-muted-foreground">
            Client
          </span>
          <Select items={items} value={clientId} onValueChange={(v) => (setClientId(v as string), setError(null))}>
            <SelectTrigger className="w-full" aria-labelledby={`give-${o.owner}`}>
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
        {o.names && o.names.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Repos it reaches</span>
            <p className="font-mono text-xs [overflow-wrap:anywhere]">
              {o.names.map((n) => (
                <span key={n} className="block">
                  {n}
                </span>
              ))}
            </p>
          </div>
        )}
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={go} disabled={busy || !clientId} focusableWhenDisabled>
            {busy ? "Giving…" : chosen ? `Give to ${chosen}` : "Give"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * afk's reader App (AFK-2650): the App an unmanaged product's team installs
 * so afk reads its code and keeps issues there, apart from the landing App
 * above. Creating it is the person's own act on GitHub, in this browser, as
 * the landing App's is; afk keeps its key and client secret and never shows
 * them. A client installs it from its own Settings › Connections (AFK-9810),
 * and each installation shows with the client that bound it.
 */
export function ReaderAppSection() {
  const { data, failure } = useDetail<{ app: { name: string; slug?: string; htmlUrl: string } | null; installations?: { owner: string; repos: number | null; client: { id: string; name: string } }[] }>(
    "/api/git-of-record/github-reader",
    { pollMs: null },
  );
  const manifest = useWrite("POST", "/api/git-of-record/github-reader/manifest", { kind: "all" });
  const [busy, setBusy] = useState(false);
  const { failure: createFailed, saying } = usePressFailure();
  async function create() {
    if (!manifest) return;
    setBusy(true);
    const res = await saying("Could not prepare the reader App's manifest", manifest<Manifest>({ body: { origin: window.location.origin } }));
    if (!createApp(res)) setBusy(false);
  }
  if (!data) return <Loading failure={failure} />;
  const installs = data.installations ?? [];
  const installUrl = data.app?.slug ? `https://github.com/apps/${data.app.slug}/installations/new` : null;
  return (
    <div className="flex flex-col gap-0.5">
      {!data.app ? (
        <>
          <AppHead
            kind="afk’s reader App"
            menu={
              manifest && (
                <Button size="sm" variant="outline" disabled={busy} focusableWhenDisabled onClick={create}>
                  {busy ? "Creating…" : "Create the reader App"}
                </Button>
              )
            }
          >
            No reader App yet
          </AppHead>
          <PressRefusal line={createFailed} />
          <p className="text-xs text-muted-foreground">
            On a product another team runs, afk reads the code and keeps issues through the reader App, which can&rsquo;t write code. A client installs it from its own Settings.
          </p>
        </>
      ) : (
        <>
          <AppHead kind="afk’s reader App" menu={installs.length > 0 && installUrl ? <InstallMenu name={data.app.name} installUrl={installUrl} /> : undefined}>
            <a href={data.app.htmlUrl} target="_blank" rel="noreferrer" className={LINK}>
              {data.app.name} <ExternalLink className="size-3" aria-hidden />
            </a>
          </AppHead>
          {installs.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              On a product another team runs, afk reads the code and keeps issues through the reader App, which can&rsquo;t write code. A client installs it from its own Settings.
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Reads code and keeps issues on a product another team runs. Installed on {installs.length === 1 ? "1 owner" : `${installs.length} owners`}:
              </p>
              <div className="my-0.5 flex flex-col">
                {installs.map((i) => (
                  <InstallationRow key={i.owner} owner={i.owner} reach={i.repos === null ? "chosen repos" : i.repos === 1 ? "1 repo" : `${i.repos} repos`}>
                    <span>{i.client.name}</span>
                  </InstallationRow>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** What Settings is told of afk's fixture writer App: nothing past `leases` on a hub that leases no proof's steps. */
interface FixtureWriterView {
  leases: boolean;
  app?: { name: string; htmlUrl: string; owner: string } | null;
  installed?: string | null;
  selection?: "all" | "selected" | null;
  installUrl?: string;
  error?: string | null;
}

/**
 * afk's fixture writer App (AFK-9602): the App a proof Do's steps lease
 * writes the GitHub fixture organization with. Drawn only on a hub that
 * leases a proof's steps. Creating it is the person's own act on GitHub, for
 * the organization they name here, as the reader App's is; installing it on
 * that organization is too. afk keeps its key and never shows it. Its
 * organization is no client's, so no client claims its installation.
 */
export function FixtureWriterSection() {
  const { data, setData, failure } = useDetail<FixtureWriterView>("/api/git-of-record/github-fixture-writer", { pollMs: null });
  const manifest = useWrite("POST", "/api/git-of-record/github-fixture-writer/manifest", { kind: "all" });
  const [naming, setNaming] = useState(false);
  // Installing happens on GitHub, in another tab: coming back reads GitHub again, while an App is made and not yet installed.
  const installing = !!data?.leases && !!data.app && !data.installed;
  useEffect(() => {
    if (!installing) return;
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      const res = await fetch("/api/git-of-record/github-fixture-writer?refresh=1").catch(() => null);
      if (res?.ok) setData(await res.json());
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [installing, setData]);
  // Most hubs lease no proof's steps, so nothing of the row is drawn until the read says this one does.
  if (!data) return <Loading failure={failure} />;
  if (!data.leases) return null;
  return (
    <div className="flex flex-col gap-0.5 border-t border-border pt-3">
      {!data.app ? (
        <>
          <AppHead
            kind="Fixture writer App"
            menu={
              manifest && (
                <Button size="sm" variant="outline" onClick={() => setNaming(true)}>
                  Create…
                </Button>
              )
            }
          >
            No fixture writer App yet
          </AppHead>
          <p className="text-xs text-muted-foreground">Writes a GitHub organization that holds fixtures alone and is no client&rsquo;s, while a proof Do holds staging&rsquo;s steps.</p>
        </>
      ) : (
        <>
          <AppHead kind="Fixture writer App">
            <a href={data.app.htmlUrl} target="_blank" rel="noreferrer" className={LINK}>
              {data.app.name} <ExternalLink className="size-3" aria-hidden />
            </a>
            {!data.installed && data.installUrl && (
              <a href={data.installUrl} target="_blank" rel="noreferrer" className={`${LINK} text-primary`}>
                Install on {data.app.owner} <ExternalLink className="size-3" aria-hidden />
              </a>
            )}
          </AppHead>
          {data.installed ? (
            <>
              <p className="text-xs text-muted-foreground">
                Writes the fixture organization {data.app.owner}, and only while a proof Do holds staging&rsquo;s steps. {data.app.owner} holds fixtures alone and is no client&rsquo;s, so no
                client claims it.
              </p>
              <div className="my-0.5 flex flex-col">
                <InstallationRow owner={data.installed} reach={data.selection === "all" ? "all repos" : "chosen repos"}>
                  <span>no client&rsquo;s</span>
                </InstallationRow>
              </div>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Install it on {data.app.owner}, the organization it was made for.</p>
          )}
        </>
      )}
      {data.error && <p className="text-xs text-destructive">{data.error}</p>}
      {naming && manifest && <FixtureOrganizationDialog send={manifest} onClose={() => setNaming(false)} />}
    </div>
  );
}

/** The organization the fixture writer App is made for, named before GitHub's manifest flow opens. */
function FixtureOrganizationDialog({ send, onClose }: { send: Sender; onClose: () => void }) {
  const [organization, setOrganization] = useState("");
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  async function create() {
    setBusy(true);
    const res = await saying("Could not prepare the fixture writer App's manifest", send<Manifest>({ body: { origin: window.location.origin, organization: organization.trim() } }));
    if (!createApp(res)) setBusy(false);
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Create the fixture writer App</DialogTitle>
          <DialogDescription className="text-xs">
            GitHub makes the App owned by this organization, installable on it alone. It writes contents, issues and pull requests, and can&apos;t make a repository,
            change one&apos;s visibility or touch the organization&apos;s settings.
          </DialogDescription>
        </DialogHeader>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">GitHub organization</span>
          <Input
            autoFocus
            value={organization}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setOrganization(e.target.value)}
            placeholder="acme-fixtures"
            className="font-mono"
          />
        </label>
        <PressRefusal line={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={create} disabled={busy || !organization.trim()} focusableWhenDisabled>
            {busy ? "Creating…" : "Create on GitHub"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
