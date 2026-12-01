"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { useDetail } from "@/lib/client-data";
import type { LeftFile } from "@/lib/moved-files";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import Loading from "./Loading";
import { useReadsAtAll, useWrite } from "./useWrite";

/**
 * *Secret files left on afk-home* in Settings at All clients (AFK-10955).
 * When afk moves its secrets into OpenBao at boot it leaves each file
 * where it was, since deleting production state is a person's act. This
 * lists each file still there, with what it held and when it moved, and an
 * Admin deletes one from a dialog. The press reads the secret back from
 * OpenBao first, so a file OpenBao doesn't hold the same value of is listed
 * without one, saying why. Audit records each deletion under Purges.
 */

const when = (at: string) => format(new Date(at), "d MMM yyyy, HH:mm");

export function MovedFilesCard() {
  if (!useReadsAtAll("/api/moved-files")) {
    return (
      <Card id="moved-files" label="Secret files left on afk-home">
        <OnlyAdminAllSees what="the secret files left on afk-home" />
      </Card>
    );
  }
  return <ReadMovedFiles />;
}

function ReadMovedFiles() {
  // Each read signs in to OpenBao to read every file's secret back, so it reads once, and again after a deletion.
  const { data, failure, refresh } = useDetail<{ files: LeftFile[] }>("/api/moved-files", { pollMs: null });
  const send = useWrite("POST", "/api/moved-files", { kind: "all" });
  const [asking, setAsking] = useState<LeftFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function remove() {
    if (!asking || !send) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await send<{ error?: string }>({ body: { file: asking.file } });
      // afk's own refusal says why; any other failure leaves whether it deleted unknown until the list is read again.
      setNote(res.ok ? `Deleted ${asking.file}.` : (res.data.error ?? `${res.line} The list says whether it was deleted.`));
      await refresh();
    } finally {
      setBusy(false);
      setAsking(null);
    }
  }

  const files = data?.files ?? [];
  return (
    <Card id="moved-files" label="Secret files left on afk-home">
      <p className="text-2xs leading-snug text-muted-foreground">
        When afk moved its secrets into OpenBao, it left on afk-home each file it read them from. Nothing reads them now, but each is a second copy of a
        secret. Delete each once you&rsquo;ve checked what it held still works: afk reads the secret back from OpenBao first, and deletes only a file whose value
        OpenBao holds too.
      </p>
      {!data ? (
        <Loading failure={failure} />
      ) : files.length === 0 ? (
        <p className="text-sm text-muted-foreground">None: afk&rsquo;s home holds no file whose secret it moved into OpenBao.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {files.map((f) => (
            <li key={f.file} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-2xs">{f.file}</p>
                <p className="text-2xs text-muted-foreground">
                  Held {f.what}; moved into OpenBao by afk&rsquo;s boot by {when(f.movedAt)}.
                  {f.why && <> afk won&rsquo;t delete it: {f.why}.</>}
                </p>
              </div>
              {f.deletable && send && (
                <Button variant="destructive" size="sm" onClick={() => setAsking(f)} disabled={busy} focusableWhenDisabled>
                  Delete…
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!send && <p className="text-2xs text-muted-foreground">Only an Admin at All clients deletes one.</p>}
      {note && (
        <p role="status" className="text-2xs text-muted-foreground">
          {note}
        </p>
      )}
      <Dialog open={asking !== null} onOpenChange={(open) => !open && setAsking(null)}>
        <DialogContent>
          {asking && (
            <>
              <DialogHeader>
                <DialogTitle>Delete the file that held {asking.what}?</DialogTitle>
                <DialogDescription>
                  afk reads the secret back from OpenBao, and deletes {asking.file} only where OpenBao holds the same value. The file is gone for good; OpenBao
                  keeps the secret, and Audit records who deleted the file.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsking(null)} disabled={busy} focusableWhenDisabled>
                  Cancel
                </Button>
                <Button variant="destructive" onClick={() => void remove()} disabled={busy} focusableWhenDisabled>
                  {busy ? "Deleting…" : "Delete"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
