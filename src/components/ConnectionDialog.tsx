"use client";

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import type { ConnectionTool } from "@/lib/connections/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/components/ui/segmented";
import { CHOICE_INPUT, RadioDot } from "@/components/ChoiceMark";
import type { Sender } from "./useWrite";
import { CheckResult, HostKeyBox, type ConnectionChecked, type ShownKey } from "./ConnectionFields";

/**
 * *+ Connection* on a client's Settings (AFK-9810, `client-add.html`): the
 * system first, then how afk signs in, then where it reaches and the
 * credential. Check asks the system whose the credential is, and Connect is
 * pressable once Check has passed on the fields as they stand. The same
 * dialog changes a connection's credential (*Change token…*, *Install on
 * more repos*), its system and place fixed. afk's reader App, and afk's
 * GitHub App (AFK-9812), go to GitHub to install, and come back to this
 * dialog; where afk's GitHub App can't check who installs it, the dialog
 * says an Admin at All clients gives its installations. Vercel (AFK-9817) connects
 * through afk's Vercel integration, installed on Vercel in another tab,
 * whose callback writes the connection, or with a person's token: one
 * reaching several teams asks which, and afk holds it to that one. A deploy
 * key's Check shows the host's key, which the Admin confirms here or later
 * on its row (AFK-9811).
 */

type System = "github" | "git" | "jira" | "confluence" | "vercel";
type SignIn = "app" | "reader" | "token" | "service" | "person" | "integration" | "deploy";

const SYSTEMS: readonly (readonly [System, string])[] = [
  ["github", "GitHub"],
  ["git", "Another git host"],
  ["jira", "Jira"],
  ["confluence", "Confluence"],
  ["vercel", "Vercel"],
];

// Jira's and Confluence's two ways in (AFK-9813): afk's own account on the site, or a person's API token, named as theirs.
const SERVICE = { value: "service", title: "A service account", says: "A scoped API token of an account the site's admin makes for afk." } as const;
const PERSON = { value: "person", title: "A person's API token", says: "An API token someone makes on their own Atlassian account, with their email." } as const;

/** afk's GitHub App, the one that lands (AFK-9812): offered where afk has made one. */
const APP = { value: "app", title: "afk’s GitHub App", says: "Lands, imports and publishes. An admin of the owner installs it on GitHub." } as const;

/** Where afk's GitHub App can't check who installs it: an Admin at All clients gives each installation (AFK-9778's answer to AFK-9812). */
const GIVE_ONLY = "afk’s GitHub App was made before afk could check who installs it, so an Admin at All clients gives each installation to a client, from Settings › All clients › Apps and integrations.";

const SIGN_INS: Record<System, { value: SignIn; title: string; says: string }[]> = {
  github: [
    { value: "reader", title: "afk's reader App", says: "Reads code and keeps issues, and can't write code. For a product another team runs." },
    { value: "token", title: "A token", says: "A fine-grained or classic token, made on GitHub by whoever lends it to afk." },
  ],
  git: [
    { value: "token", title: "A token", says: "A token made on the host, with the user name it asks for." },
    {
      value: "deploy",
      title: "A deploy key",
      says: "Over SSH, so each repo's remote is git@…. Check shows the host's key for you to confirm before anything is fetched or pushed. It lands and imports.",
    },
  ],
  jira: [SERVICE, PERSON],
  confluence: [SERVICE, PERSON],
  vercel: [
    { value: "integration", title: "afk's Vercel integration", says: "Installed by the team from Vercel. Opens Vercel in another tab." },
    { value: "token", title: "A token", says: "A token someone makes on their Vercel account, scoped to the team." },
  ],
};

/** The tool a system and a way in write. */
function toolOf(system: System, signIn: SignIn): ConnectionTool {
  if (system === "github") return signIn === "app" ? "github-app" : signIn === "reader" ? "github" : "git";
  if (system === "vercel") return "vercel";
  return system;
}

/** A connection the dialog changes: its tool and reach stay. */
export interface Changing {
  id: string;
  tool: ConnectionTool;
  reach: string;
  name: string;
  /** Whose the credential is, as Check found it: an Atlassian person's token changes as one (AFK-9813). */
  identityKind?: string;
}

interface Draft {
  reach: string;
  user: string;
  email: string;
  credential: string;
  lapsesAt: string;
}

const EMPTY: Draft = { reach: "", user: "", email: "", credential: "", lapsesAt: "" };

/**
 * The credential as the routes read it (`readPastedKey`): a token with its
 * user name, a person's API token with their email, or a deploy key as its
 * private key (AFK-9811), as JSON, else the text.
 */
function credentialOf(tool: ConnectionTool, signIn: SignIn, d: Draft): string {
  if (!d.credential.trim()) return "";
  if (tool === "git" && signIn === "deploy") return JSON.stringify({ privateKey: d.credential.trim() });
  if (tool === "git") return JSON.stringify({ user: d.user.trim(), token: d.credential.trim() });
  if (signIn === "person") return JSON.stringify({ email: d.email.trim(), token: d.credential.trim() });
  return d.credential;
}

/** A deploy key's host as the routes read it: `ssh://host`, where the person typed the host alone (AFK-9811). */
function sshReach(typed: string): string {
  const t = typed.trim();
  return /^ssh:\/\//i.test(t) || t.includes("@") ? t : t && `ssh://${t}`;
}

export default function ConnectionDialog({
  clientName,
  check,
  connect,
  install,
  vercelInstall,
  appMode = null,
  appInstall = null,
  changing,
  onClose,
  onDone,
}: {
  clientName: string;
  /** `POST /api/clients/<id>/connections/check`. */
  check: Sender | null;
  /** `POST /api/clients/<id>/connections`, or the connection's PATCH where `changing` names it. */
  connect: Sender | null;
  /** The press of *Install afk's reader App*, where GitHub's reader App installs here; null where it takes a key, as on a tier with no App. */
  install: Sender | null;
  /** `POST /api/clients/<id>/connections/vercel`: a press of *Install afk's Vercel integration*. */
  vercelInstall?: Sender | null;
  /** How afk's GitHub App is added here (AFK-9812): through GitHub's checked flow, given at All clients, or not at all where afk has none. */
  appMode?: "checked" | "give" | null;
  /** The press of *Install afk's GitHub App*: the same route as the reader App's, with its own tool. */
  appInstall?: Sender | null;
  changing?: Changing;
  onClose: () => void;
  /** The connection written: its id. */
  onDone: (id: string) => void;
}) {
  const fixed = changing ? systemOf(changing.tool, changing.reach, changing.identityKind) : null;
  const signIns = (s: System) => (s === "github" && appMode ? [APP, ...SIGN_INS.github] : SIGN_INS[s]);
  const [system, setSystem] = useState<System>(fixed?.system ?? "github");
  const [signIn, setSignIn] = useState<SignIn>(fixed?.signIn ?? signIns("github")[0].value);
  const [draft, setDraft] = useState<Draft>(changing ? { ...EMPTY, reach: changing.reach.replace(/^https:\/\/github\.com\//, "") } : EMPTY);
  const [checked, setChecked] = useState<(ConnectionChecked & { classicLine?: string; hostKeys?: ShownKey[] }) | null>(null);
  // The host key the Admin confirmed here, which Connect pins (AFK-9811).
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"check" | "connect" | null>(null);
  // The teams a Vercel token reaches, where it reaches several: the Team field then asks which (AFK-9817).
  const [teams, setTeams] = useState<string[] | null>(null);
  const tool = toolOf(system, signIn);
  const reader = tool === "github" && install !== null;
  // afk's GitHub App installs through the same checked flow, where the App can run it (AFK-9812).
  const app = tool === "github-app";
  const given = app && appMode === "give";
  const vercel = system === "vercel";
  const deploy = signIn === "deploy";
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setChecked(null);
    setConfirmed(null);
    setError(null);
  };
  const pick = (s: System) => {
    setSystem(s);
    setSignIn(signIns(s)[0].value);
    setDraft(EMPTY);
    setChecked(null);
    setConfirmed(null);
    setError(null);
    setTeams(null);
  };
  const person = signIn === "person";
  const tokenField = (tool === "git" && !deploy) || person || vercel;
  const body = () => ({
    tool,
    reach: changing?.reach ?? (deploy ? sshReach(draft.reach) : draft.reach),
    credential: credentialOf(tool, signIn, draft),
    lapsesAt: deploy ? null : draft.lapsesAt || null,
    ...(confirmed && !changing ? { hostKey: confirmed } : {}),
  });
  // Changing, an empty credential keeps the one afk holds, which Check asks again; a person's new token comes with their email. A Vercel token names its team itself (AFK-9817).
  const ready = vercel
    ? !!changing || !!draft.credential.trim()
    : !!draft.reach.trim() && (reader || (app && !given) || (!!changing && !draft.credential.trim()) || (!!draft.credential.trim() && (!person || !!draft.email.trim())));

  async function runCheck() {
    if (!check) return;
    setBusy("check");
    setError(null);
    const res = await check<ConnectionChecked & { classicLine?: string; hostKeys?: ShownKey[]; error?: string; teams?: string[] }>({ body: body() });
    setBusy(null);
    if (!res.ok) {
      const asked = res.data?.teams;
      if (vercel && asked?.length) setTeams(asked);
      return setError(res.line);
    }
    setChecked(res.data);
  }

  async function save() {
    if (!connect) return;
    setBusy("connect");
    setError(null);
    const b = body();
    const res = await connect<{ connection: string; error?: string }>({
      body: changing ? { credential: b.credential, ...(draft.lapsesAt ? { lapsesAt: draft.lapsesAt } : {}) } : b,
    });
    setBusy(null);
    if (!res.ok) return setError(res.line);
    onDone(res.data.connection);
  }

  const id = "connection-dialog";
  const field = "flex min-w-0 flex-col gap-1 text-xs text-muted-foreground";
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{changing ? `Change ${changing.name}` : `Add a connection for ${clientName}`}</DialogTitle>
          <DialogDescription className="text-xs">afk keeps the key on its server and never shows it again. Check asks the system whose it is.</DialogDescription>
        </DialogHeader>
        {!changing && (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">System</span>
            <Segmented label="System" options={SYSTEMS} value={system} onChange={pick} />
          </div>
        )}
        {!changing && (
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-xs text-muted-foreground">How afk signs in</legend>
            <div className="flex flex-col gap-2">
              {signIns(system).map((c) => (
                <label
                  key={c.value}
                  className={`relative flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 ${
                    signIn === c.value ? "border-primary bg-primary-soft" : "border-border hover:bg-muted"
                  }`}
                >
                  <input
                    type="radio"
                    name={`${id}-sign-in`}
                    value={c.value}
                    checked={signIn === c.value}
                    onChange={() => (setSignIn(c.value), setChecked(null), setConfirmed(null), setError(null))}
                    className={CHOICE_INPUT}
                  />
                  <RadioDot className="mt-0.5" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-medium">{c.title}</span>
                    <span className="text-xs text-muted-foreground">{c.says}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {vercel && signIn === "integration" && !changing ? (
          <VercelInstall id={id} send={vercelInstall ?? null} />
        ) : (
        <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
          {!changing && !vercel && (
            <label className={`${field} ${tool === "git" && system === "git" ? "sm:col-span-2" : ""}`} htmlFor={`${id}-reach`}>
              {system === "github" ? "Owner" : system === "git" ? "Host" : "Site"}
              <Input
                id={`${id}-reach`}
                value={draft.reach}
                className="font-mono"
                spellCheck={false}
                placeholder={system === "github" ? "harbour-foods" : system === "git" ? (deploy ? "git@gitlab.acme.dev" : "https://gitlab.acme.dev") : "harbour-foods.atlassian.net"}
                onChange={(e) => set({ reach: e.target.value })}
              />
            </label>
          )}
          {vercel && teams && !changing && (
            <div className="flex flex-col gap-1 sm:col-span-2">
              <label className={field} htmlFor={`${id}-team`}>
                Team
                <Input
                  id={`${id}-team`}
                  value={draft.reach}
                  className="font-mono"
                  spellCheck={false}
                  placeholder={teams[0]}
                  aria-describedby={`${id}-team-help`}
                  onChange={(e) => set({ reach: e.target.value })}
                />
              </label>
              <span id={`${id}-team-help`} className="text-xs text-muted-foreground">
                This token reaches {teams.join(", ")}. afk uses it on the team you name, and on no other.
              </span>
            </div>
          )}
          {given ? (
            <p className="text-xs text-muted-foreground sm:col-span-2">{GIVE_ONLY}</p>
          ) : reader || app ? (
            <ReaderInstall
              id={id}
              which={app ? "app" : "reader"}
              owner={changing?.reach ?? draft.reach.trim()}
              send={app ? appInstall : install}
              onBinding={(state) => set({ credential: JSON.stringify({ binding: state }) })}
            />
          ) : (
            <>
              {tool === "git" && system === "git" && !deploy && (
                <div className="flex flex-col gap-1">
                  <label className={field} htmlFor={`${id}-user`}>
                    User name
                    <Input id={`${id}-user`} value={draft.user} autoComplete="off" spellCheck={false} className="font-mono" aria-describedby={`${id}-user-help`} onChange={(e) => set({ user: e.target.value })} />
                  </label>
                  <span id={`${id}-user-help`} className="text-xs text-muted-foreground">
                    As the host asks it: oauth2 on GitLab, x-token-auth on Bitbucket. Leave it blank where any will do.
                  </span>
                </div>
              )}
              {person && (
                <label className={field} htmlFor={`${id}-email`}>
                  Email
                  <Input
                    id={`${id}-email`}
                    type="email"
                    value={draft.email}
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    placeholder={changing ? "With a new token: the email it was made under" : undefined}
                    onChange={(e) => set({ email: e.target.value })}
                  />
                </label>
              )}
              {!vercel && !deploy && (
                <label className={field} htmlFor={`${id}-lapses`}>
                  {tokenField ? "Token lapses on" : "Key lapses on, where the site doesn’t say"}
                  <Input id={`${id}-lapses`} type="date" value={draft.lapsesAt} onChange={(e) => set({ lapsesAt: e.target.value })} />
                </label>
              )}
              <label className={`${field} sm:col-span-2`} htmlFor={`${id}-key`}>
                {deploy ? "Deploy key (private key, no passphrase)" : tool === "git" || vercel ? "Token" : person ? "API token" : "Key"}
                {/* Every way in but a deploy key is one line, masked as it is pasted (AFK-10448). */}
                {!deploy ? (
                  <Input
                    id={`${id}-key`}
                    type="password"
                    value={draft.credential}
                    autoComplete="off"
                    className="font-mono"
                    placeholder={changing ? `Leave empty to keep the ${tokenField ? "token" : "key"} afk holds` : undefined}
                    onChange={(e) => set({ credential: e.target.value })}
                  />
                ) : (
                  <Textarea
                    id={`${id}-key`}
                    value={draft.credential}
                    autoComplete="off"
                    spellCheck={false}
                    className="max-h-48 min-h-24 font-mono text-xs"
                    placeholder={changing ? "Leave empty to keep the key afk holds" : "-----BEGIN OPENSSH PRIVATE KEY-----"}
                    onChange={(e) => set({ credential: e.target.value })}
                  />
                )}
              </label>
            </>
          )}
        </div>
        )}
        <CheckResult checked={checked} error={error} tool={tool} />
        {checked?.classicLine && <p className="text-xs text-muted-foreground">{checked.classicLine}</p>}
        {checked?.hostKeys && !changing && (
          <HostKeyBox host={checked.identityLine.replace(/^A deploy key for /, "").replace(/:\d+$/, "")} keys={checked.hostKeys} pinned="none" pin={null} confirmed={confirmed} onConfirm={(k) => setConfirmed(k.line)} />
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Cancel
          </Button>
          {(vercel && signIn === "integration" && !changing) || given ? null : !checked ? (
            <Button variant="outline" onClick={runCheck} disabled={!check || !ready || busy !== null} focusableWhenDisabled>
              {busy === "check" ? "Checking…" : "Check"}
            </Button>
          ) : (
            <Button onClick={save} disabled={!connect || busy !== null} focusableWhenDisabled>
              {busy === "connect" ? "Connecting…" : changing ? "Save" : "Connect"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The system and way in a connection was made with, for a Change. */
function systemOf(tool: ConnectionTool, reach: string, identityKind?: string): { system: System; signIn: SignIn } {
  if (tool === "vercel") return { system: "vercel", signIn: "token" };
  if (tool === "github-app") return { system: "github", signIn: "app" };
  if (tool === "github" || tool === "github-issues") return { system: "github", signIn: "reader" };
  if (tool === "git") return { system: /^https:\/\/github\.com\//.test(reach) ? "github" : "git", signIn: /^ssh:\/\//.test(reach) ? "deploy" : "token" };
  return { system: tool, signIn: identityKind === "atlassian" ? "person" : "service" };
}

/** What a press of Install gets back: the pending binding's state, and GitHub's pages that carry it. */
interface BindingStart {
  state: string;
  owner: string;
  installUrl: string;
  authorizeUrl: string;
}

/**
 * afk's reader App in place of a key (AFK-2650), or afk's GitHub App
 * (`which: "app"`, AFK-9812): GitHub's install page opens in a new tab,
 * carrying a state afk issued to this person, or its authorise page where
 * the App is installed already. Check waits until GitHub has sent the
 * person back.
 */
function ReaderInstall({ id, which, owner, send, onBinding }: { id: string; which: "reader" | "app"; owner: string; send: Sender | null; onBinding: (state: string) => void }) {
  const name = which === "app" ? "afk's GitHub App" : "afk's reader App";
  /** The page the press opens, while afk issues its state. */
  const [busy, setBusy] = useState<"installUrl" | "authorizeUrl" | null>(null);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function open(page: "installUrl" | "authorizeUrl") {
    if (!send) return;
    // Opened now, in the press, so the browser lets it; pointed at GitHub once afk has issued the state.
    const tab = window.open("", "_blank");
    setBusy(page);
    setError(null);
    const res = await send<BindingStart & { error?: string }>({ body: { tool: which === "app" ? "github-app" : "github", place: owner } });
    setBusy(null);
    if (!res.ok) {
      tab?.close();
      return setError(res.line);
    }
    onBinding(res.data.state);
    setStarted(true);
    if (tab) {
      tab.opener = null;
      tab.location.href = res.data[page];
    } else window.open(res.data[page], "_blank", "noopener");
  }
  return (
    <div className="flex flex-col gap-2 sm:col-span-2" id={`${id}-install`}>
      <p className="text-xs text-muted-foreground">
        {owner
          ? `GitHub asks you to install ${name} on ${owner}, or to confirm you can reach it where it's installed already. afk then holds that installation for this client alone.`
          : "Name the owner first."}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => open("installUrl")} disabled={!send || busy !== null || !owner} focusableWhenDisabled>
          {busy === "installUrl" ? "Opening GitHub…" : `Install ${name.replace("'", "’")}`} <ExternalLink aria-hidden />
        </Button>
        <Button size="sm" variant="ghost" onClick={() => open("authorizeUrl")} disabled={!send || busy !== null || !owner} focusableWhenDisabled>
          {busy === "authorizeUrl" ? "Opening GitHub…" : "It’s installed: confirm on GitHub"} <ExternalLink aria-hidden />
        </Button>
      </div>
      {started && !error && (
        <p className="text-xs text-muted-foreground" role="status">
          GitHub is open in another tab. Once it sends you back, Check finishes here.
        </p>
      )}
      <CheckResult error={error} />
    </div>
  );
}

/**
 * afk's Vercel integration in place of a token (AFK-6275, AFK-9817):
 * Vercel's install page opens in a new tab, carrying a state afk issued to
 * this person for this client, and Vercel's callback writes the connection.
 * The client's Connections reads its list again when this tab comes back.
 */
function VercelInstall({ id, send }: { id: string; send: Sender | null }) {
  const [busy, setBusy] = useState(false);
  // The link afk issued, once Vercel is open on it.
  const [started, setStarted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function open() {
    if (!send) return;
    // Opened now, in the press, so the browser lets it; pointed at Vercel once afk has issued the state.
    const tab = window.open("", "_blank");
    setBusy(true);
    setError(null);
    const res = await send<{ installUrl?: string; error?: string }>({ body: {} });
    if (!res.ok || !res.data.installUrl) {
      setBusy(false);
      tab?.close();
      return setError(res.ok ? "afk didn't answer with a link to Vercel. Press Install again." : res.line);
    }
    // Opening Vercel… gives way, in the same render, to the line saying Vercel is open, drawn from afk's answer.
    setStarted(res.data.installUrl);
    setBusy(false);
    // On the tier the stand-in's install is afk's own callback, a path: made whole here, against this page.
    const url = new URL(res.data.installUrl, window.location.href).href;
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else window.open(url, "_blank", "noopener");
  }
  return (
    <div className="flex flex-col gap-2" id={`${id}-vercel`}>
      <p className="text-xs text-muted-foreground">
        Vercel asks you to install afk&rsquo;s Vercel integration on a team. afk then holds that installation for this client alone.
      </p>
      <div>
        <Button size="sm" variant="outline" onClick={open} disabled={!send || busy} focusableWhenDisabled>
          {busy ? "Opening Vercel…" : "Install afk’s Vercel integration"} <ExternalLink aria-hidden />
        </Button>
      </div>
      {started && !error && (
        <p className="text-xs text-muted-foreground" role="status">
          Vercel is open in another tab. Once it sends you back, the team shows in this client&rsquo;s Connections.
        </p>
      )}
      <CheckResult error={error} />
    </div>
  );
}
