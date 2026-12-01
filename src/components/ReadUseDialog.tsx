"use client";

import { useState } from "react";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CHOICE_INPUT, RadioDot } from "@/components/ChoiceMark";
import type { useWrite } from "./useWrite";
import { CheckLine } from "./ConnectionFields";

/**
 * ⋯ › *Read by every session…* on a client's Confluence connection
 * (AFK-9816, the last entry of `client-kinds.html`): the spaces every
 * session on the client's products reads through it, with `search_wiki`,
 * `read_wiki_page` and `read_wiki_attachment`. Save checks each space with the connection's key, and
 * an empty list on a connection that has spaces stops the reading.
 *
 * On a token's or the reader App's code connection (AFK-9815), *Every repo*
 * under its GitHub owner or *These repos*, which every session reads
 * through the gateway; on another git host, the repos alone. *Stop reading*
 * stops it.
 */
export default function ReadUseDialog({
  clientName,
  connection: c,
  send,
  onClose,
  onDone,
}: {
  clientName: string;
  connection: ClientConnectionView;
  send: NonNullable<ReturnType<typeof useWrite>>;
  onClose: () => void;
  onDone: () => void;
}) {
  const had = c.uses.find((u) => u.purpose === "read" && u.productId === null) ?? null;
  if (c.tool !== "confluence") return <CodeReadDialog clientName={clientName} connection={c} had={had} send={send} onClose={onClose} onDone={onDone} />;
  return <WikiReadDialog clientName={clientName} connection={c} had={had} send={send} onClose={onClose} onDone={onDone} />;
}

type Props = {
  clientName: string;
  connection: ClientConnectionView;
  had: ClientConnectionView["uses"][number] | null;
  send: NonNullable<ReturnType<typeof useWrite>>;
  onClose: () => void;
  onDone: () => void;
};

function WikiReadDialog({ clientName, connection: c, had, send, onClose, onDone }: Props) {
  const [spaces, setSpaces] = useState(had?.scope ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopping = !!had && spaces.trim() === "";

  async function save() {
    setBusy(true);
    const res = await send<{ error?: string }>({ body: { read: stopping ? null : { spaces } } });
    setBusy(false);
    if (!res.ok) return setError(res.line);
    onDone();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>What every session of {clientName} reads</DialogTitle>
          <DialogDescription className="text-xs">
            Every session on {clientName}&rsquo;s products reads these, and none of them writes through it. No session holds the key.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5 rounded-md border border-border p-3">
          <p className="text-sm break-words">
            {c.name} <span className="text-muted-foreground">· {c.identityLine}</span>
          </p>
          <Label htmlFor={`read-${c.id}`} className="text-xs">
            Spaces
          </Label>
          <Input
            id={`read-${c.id}`}
            value={spaces}
            placeholder="PAY, OPS"
            maxLength={2000}
            autoFocus
            className="font-mono"
            onChange={(e) => setSpaces(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !busy && (spaces.trim() || had) && save()}
          />
          <p className="text-xs text-muted-foreground">
            {stopping ? `Saving with no spaces stops ${clientName}'s sessions reading this wiki.` : "Each space by its key. Save checks the key can read each one."}
          </p>
        </div>
        <CheckLine error={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || (!had && !spaces.trim())} focusableWhenDisabled variant={stopping ? "destructive" : "default"}>
            {busy ? "Saving…" : stopping ? "Stop reading" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The GitHub owner a code connection reaches, or null on another git host. */
function ownerOf(c: Pick<ClientConnectionView, "tool" | "reach">): string | null {
  if (c.tool === "github") return c.reach;
  return /^https:\/\/github\.com\/([A-Za-z0-9-]+)$/i.exec(c.reach)?.[1] ?? null;
}

/** The repos a use's scope names, as a person typed them: names under the owner on GitHub, URLs elsewhere. */
function typedRepos(c: Pick<ClientConnectionView, "tool" | "reach">, scope: string): string {
  const owner = ownerOf(c);
  return scope
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((r) => (owner ? r.replace(/^https:\/\/github\.com\//i, "").replace(new RegExp(`^${owner}/`, "i"), "").replace(/\.git$/, "") : r))
    .join(", ");
}

function CodeReadDialog({ clientName, connection: c, had, send, onClose, onDone }: Props) {
  const owner = ownerOf(c);
  const [every, setEvery] = useState(!!owner && (had ? had.scope.trim() === "*" : true));
  const [repos, setRepos] = useState(had && had.scope.trim() !== "*" ? typedRepos(c, had.scope) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reaches = c.tool === "github" ? "afk’s reader App reaches" : "the token reaches";

  async function save(stop = false) {
    setBusy(true);
    const named = repos
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((r) => (owner && !r.includes("/") ? `${owner}/${r}` : r))
      .join(", ");
    const res = await send<{ error?: string }>({ body: { read: stop ? null : { repos: every ? "*" : named } } });
    setBusy(false);
    if (!res.ok) return setError(res.line);
    onDone();
  }

  const choices = owner
    ? [
        // The reader App reaches the repos it was installed on for this connection, so only a token's reach grows later.
        { every: true, title: "Every repo", says: c.tool === "github" ? `Whatever ${reaches} under ${owner}.` : `Whatever ${reaches} under ${owner}, now and later.` },
        { every: false, title: "These repos", says: "Only the repos you name." },
      ]
    : [];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>What every session of {clientName} reads</DialogTitle>
          <DialogDescription className="text-xs">
            Every session on {clientName}&rsquo;s products reads these, and none of them writes through it. No session holds the key.
          </DialogDescription>
        </DialogHeader>
        <fieldset className="flex flex-col gap-1.5 rounded-md border border-border p-3">
          <legend className="sr-only">What {clientName}&rsquo;s sessions read through {c.name}</legend>
          <p className="text-sm break-words">
            {c.name} <span className="text-muted-foreground">· {c.identityLine}</span>
          </p>
          {choices.map((o) => (
            <label
              key={o.title}
              className={`relative flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 ${every === o.every ? "border-primary bg-primary-soft" : "border-border hover:bg-muted"}`}
            >
              <input type="radio" name={`read-${c.id}`} checked={every === o.every} onChange={() => (setEvery(o.every), setError(null))} className={CHOICE_INPUT} />
              <RadioDot className="mt-0.5" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">{o.title}</span>
                <span className="text-xs text-muted-foreground">{o.says}</span>
              </span>
            </label>
          ))}
          {!every && (
            <>
              <Label htmlFor={`read-repos-${c.id}`} className="text-xs">
                Repos
              </Label>
              <Input
                id={`read-repos-${c.id}`}
                value={repos}
                placeholder={owner ? "payments-api, ledger" : `${c.reach}/pay/api`}
                maxLength={2000}
                autoFocus
                spellCheck={false}
                className="font-mono"
                onChange={(e) => (setRepos(e.target.value), setError(null))}
                onKeyDown={(e) => e.key === "Enter" && !busy && repos.trim() && save()}
              />
              <p className="text-xs text-muted-foreground">{owner ? `Each by its name under ${owner}.` : "Each by its URL."}</p>
            </>
          )}
        </fieldset>
        <CheckLine error={error} />
        <DialogFooter>
          {had && (
            <Button variant="destructive" className="sm:mr-auto" onClick={() => save(true)} disabled={busy}>
              Stop reading
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => save()} disabled={busy || (!every && !repos.trim())} focusableWhenDisabled>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
