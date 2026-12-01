"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { failureLine } from "@/lib/client-data";
import type { PurgeLookup } from "@/lib/doc-purge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Card from "./SettingsCard";
import { useWrite } from "./useWrite";

/**
 * *Purge a deleted document* in Settings at All clients (AFK-6802). A
 * deleted document's versions stay readable under the owner it last had,
 * so an Admin at All clients removes them for good when they hold what
 * should never have been written there. Look the id up, check the title
 * and owner, then purge from a dialog. Audit records it under Purges.
 */

const when = (at: string) => format(new Date(at), "d MMM yyyy, HH:mm");

function Found({ found }: { found: PurgeLookup }) {
  if (found.state === "none") return <p className="text-2xs text-muted-foreground">No document ever had that id.</p>;
  if (found.state === "exists") return <p className="text-2xs text-muted-foreground">&ldquo;{found.title}&rdquo; still exists. Delete it first, then purge it here.</p>;
  if (found.state === "purged") {
    return (
      <p className="text-2xs text-muted-foreground">
        &ldquo;{found.title}&rdquo; was purged{found.by ? ` by ${found.by}` : ""} on {when(found.at)}.
      </p>
    );
  }
  return (
    <p className="text-2xs">
      &ldquo;{found.title}&rdquo;, last owned by {found.owner}, deleted on {when(found.deletedAt)}: {found.versions} version{found.versions === 1 ? "" : "s"} kept.
    </p>
  );
}

export function DocPurgeCard() {
  const send = useWrite("POST", "/api/doc-purge", { kind: "all" });
  const [id, setId] = useState("");
  const [found, setFound] = useState<{ id: string; found: PurgeLookup } | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function lookUp(e: React.FormEvent) {
    e.preventDefault();
    const at = id.trim();
    if (!at) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch(`/api/doc-purge?id=${encodeURIComponent(at)}`).catch((e: unknown) => e);
      if (!(res instanceof Response) || !res.ok) {
        setFound(null);
        setNote(await failureLine(res));
      } else setFound({ id: at, found: ((await res.json()) as { found: PurgeLookup }).found });
    } catch (e) {
      setFound(null);
      setNote(await failureLine(e));
    } finally {
      setBusy(false);
    }
  }

  async function purge() {
    if (!found || !send) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await send<{ error?: string; title?: string; purged?: number }>({ body: { id: found.id } });
      // afk's own refusal says why; any other failure leaves whether it purged unknown until it is looked up again.
      if (!res.ok) setNote(res.data.error ?? `${res.line} Look it up again to see whether it was purged.`);
      else {
        setNote(`Purged ${res.data.purged} version${res.data.purged === 1 ? "" : "s"} of “${res.data.title}”.`);
        setFound(null);
        setId("");
      }
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <Card id="doc-purge" label="Purge a deleted document">
      <p className="text-2xs leading-snug text-muted-foreground">
        A deleted document&rsquo;s versions can still be read where it was last kept. When they hold what should never have been written there, such as another
        client&rsquo;s data, purge them: every version is removed for good, and Audit records who purged it.
      </p>
      <form className="flex items-center gap-2" onSubmit={(e) => void lookUp(e)}>
        <Input
          aria-label="Deleted document's id"
          placeholder="Document id"
          value={id}
          onChange={(e) => setId(e.target.value)}
          disabled={!send || busy}
          className="font-mono"
        />
        <Button type="submit" variant="outline" disabled={!send || busy || !id.trim()} focusableWhenDisabled>
          {busy && !asking ? "Looking up…" : "Look up"}
        </Button>
      </form>
      {found && <Found found={found.found} />}
      {found?.found.state === "deleted" && (
        <div>
          <Button variant="destructive" onClick={() => setAsking(true)} disabled={busy} focusableWhenDisabled>
            Purge…
          </Button>
        </div>
      )}
      {!send && <p className="text-2xs text-muted-foreground">Only an Admin at All clients purges a document.</p>}
      {note && (
        <p role="status" className="text-2xs text-muted-foreground">
          {note}
        </p>
      )}
      <Dialog open={asking} onOpenChange={(open) => !open && setAsking(false)}>
        <DialogContent>
          {found?.found.state === "deleted" && (
            <>
              <DialogHeader>
                <DialogTitle>Purge &ldquo;{found.found.title}&rdquo;?</DialogTitle>
                <DialogDescription>
                  {found.found.versions === 1 ? "Its one version is" : `All ${found.found.versions} versions are`} removed for good. Only a note of who purged it, and when, stays.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsking(false)} disabled={busy} focusableWhenDisabled>
                  Cancel
                </Button>
                <Button variant="destructive" onClick={() => void purge()} disabled={busy} focusableWhenDisabled>
                  {busy ? "Purging…" : "Purge"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
