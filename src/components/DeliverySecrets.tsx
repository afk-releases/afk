"use client";

import { useState } from "react";
import { Ellipsis, Trash2 } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import Loading, { ReadFailed } from "./Loading";
import PressRefusal from "./PressRefusal";
import { useWrite, type Sender } from "./useWrite";

/** A delivery secret as the route answers it: its name and the reference a target names, never what it holds. */
export interface DeliverySecretView {
  name: string;
  ref: string;
}

/**
 * A client's delivery secrets (AFK-1932), under its Credentials card: what
 * a delivery target names as its credential, such as a hub deliverer's
 * kubeconfig, read only by afk's delivery code and never handed to a
 * session. A person pastes one here, and it goes from the browser to the
 * store and through no session. Each row says its name and the reference a
 * target names, never what it holds.
 *
 * A Vercel team is the client's connection (AFK-9817), connected from its
 * Connections, so nothing of Vercel shows here.
 *
 * An Admin removes one from its row's menu (AFK-8310), through a dialog
 * that names it, says what still names it, which refuses the remove, and
 * warns where afk made the key it holds, which nothing can make again.
 */
export default function DeliverySecrets({ clientId }: { clientId: string }) {
  const base = `/api/clients/${encodeURIComponent(clientId)}/delivery-secrets`;
  const { data, setData, failure } = useDetail<{ secrets: DeliverySecretView[] }>(base);
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // The client's Admin, as the routes' needs say: a Member reads the secrets' names with nothing to add.
  const add = useWrite("POST", base, { kind: "client", id: clientId });
  // The same Admin removes one: a sender for the route, each press naming its secret.
  const remove = useWrite("DELETE", `${base}/name`, { kind: "client", id: clientId });
  const secrets = data?.secrets ?? null;

  return (
    <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {secrets?.length ? `Delivery secrets · ${secrets.length}` : "Delivery secrets"}
        </span>
        <span className="ml-auto flex flex-wrap justify-end gap-x-2">
          {add && (
            <Button variant="link" size="sm" className="text-xs" onClick={() => setOpen(true)}>
              + Delivery secret
            </Button>
          )}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        Credentials that delivery targets name, read only by afk&apos;s delivery code and never by a session.
      </p>
      {!secrets ? (
        <Loading failure={failure} />
      ) : (
        secrets.map((secret) => (
          <div key={secret.name}>
            <div className="flex min-w-0 items-center gap-2.5">
              <p className="min-w-0 truncate font-mono text-sm">{secret.name}</p>
              {remove && (
                <span className="ml-auto">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          title={`More for ${secret.name}`}
                          aria-label={`More for ${secret.name}`}
                          className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                        />
                      }
                    >
                      <Ellipsis />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem variant="destructive" onClick={() => setRemoving(secret.name)}>
                        <Trash2 />
                        Remove
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </span>
              )}
            </div>
            <p className="truncate font-mono text-2xs text-muted-foreground">{secret.ref}</p>
          </div>
        ))
      )}
      {removing && remove && (
        <RemoveDeliverySecretDialog
          url={`${base}/${encodeURIComponent(removing)}`}
          name={removing}
          send={remove}
          onClose={() => setRemoving(null)}
          onRemoved={(next) => {
            setData({ ...data, secrets: next });
            setRemoving(null);
          }}
        />
      )}
      {open && add && (
        <DeliverySecretDialog
          send={add}
          onClose={() => setOpen(false)}
          onSaved={(next) => {
            setData({ ...data, secrets: next });
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function DeliverySecretDialog({
  send,
  onClose,
  onSaved,
}: {
  send: Sender;
  onClose: () => void;
  onSaved: (secrets: DeliverySecretView[]) => void;
}) {
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  // Set once the store says the name holds something: the next save writes over it.
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; exists?: boolean; secrets: DeliverySecretView[] }>({
      body: { name: name.trim(), content, replace: replacing },
    });
    setSaving(false);
    if (res.ok) return onSaved(res.data.secrets);
    if (res.data.exists) setReplacing(true);
    setError(res.line);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Add a delivery secret</DialogTitle>
          <DialogDescription className="text-xs">
            Pasted straight into afk&apos;s store for a delivery target to name, such as a deliverer&apos;s kubeconfig. No session ever reads it, and afk never shows it again.
          </DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          value={name}
          maxLength={63}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setName(e.target.value);
            setReplacing(false);
          }}
          placeholder="Name, e.g. hub-deliverer"
          className="font-mono"
        />
        <Textarea
          value={content}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setContent(e.target.value)}
          placeholder="Paste the value"
          className="max-h-48 min-h-24 font-mono"
        />
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={replacing ? "destructive" : "default"}
            onClick={save}
            disabled={saving || !name.trim() || !content.trim()}
          >
            {saving ? "Saving…" : replacing ? "Replace" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the Remove dialog reads on open (AFK-8310): what still names the secret, and whether afk made the key it holds. */
interface RemoveCheck {
  holders: string[];
  born: "identity" | "key" | null;
}

/** Why a key afk made can't come back, by what it is. */
const BORN_WORDS: Record<"identity" | "key", string> = {
  identity:
    "It holds a signing identity. If afk made the key, it exists nowhere else and can't be made again. Revoke the certificate at Apple first.",
  key: "It holds a signing key. If afk made it, it exists nowhere else and can't be made again.",
};

function RemoveDeliverySecretDialog({
  url,
  name,
  send,
  onClose,
  onRemoved,
}: {
  url: string;
  name: string;
  send: Sender;
  onClose: () => void;
  onRemoved: (secrets: DeliverySecretView[]) => void;
}) {
  const { data: check, failure, missing } = useDetail<RemoveCheck>(url, { pollMs: null });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = (check?.holders.length ?? 0) > 0;

  async function removeIt() {
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; secrets: DeliverySecretView[] }>({ url });
    setSaving(false);
    if (res.ok) return onRemoved(res.data.secrets);
    setError(res.line);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">Remove {name}?</DialogTitle>
          <DialogDescription className="text-xs">
            afk deletes every version of this delivery secret, and can&apos;t put it back.
          </DialogDescription>
        </DialogHeader>
        {!check && !failure && !missing && <Loading />}
        {missing && <p className="text-xs text-muted-foreground">afk holds no delivery secret named {name} any more.</p>}
        {failure && <ReadFailed failure={failure} className="text-xs" />}
        {check && held && (
          <p className="text-xs text-destructive [overflow-wrap:anywhere]">
            It can&apos;t be removed while {check.holders.join(", ")} {check.holders.length === 1 ? "names" : "name"} it. Change or remove{" "}
            {check.holders.length === 1 ? "that" : "those"} first.
          </p>
        )}
        {check?.born && <p className="text-xs text-muted-foreground">{BORN_WORDS[check.born]}</p>}
        {error && (
          <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={removeIt} disabled={saving || !check || held}>
            {saving ? "Removing…" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
