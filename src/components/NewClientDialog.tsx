"use client";

import { useState } from "react";
import type { Client } from "@/lib/domain/clients";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Sender } from "./useWrite";
import PressRefusal from "./PressRefusal";

/** New client…'s dialog, opened only where its opener has a sender for `POST /api/clients`. */
export default function NewClientDialog({
  send,
  onClose,
  onCreated,
}: {
  send: Sender;
  onClose: () => void;
  onCreated: (client: Client) => void;
}) {
  const [name, setName] = useState("");
  const [todoPrefix, setTodoPrefix] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; client: Client }>({
      body: { name: name.trim(), todoPrefix: todoPrefix.trim() },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    onCreated(res.data.client);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>New client</DialogTitle>
          <DialogDescription className="text-xs">
            A client is the entity that owns products — a company or organisation
            you work on behalf of. OSS and personal work goes under the built-in
            Personal client.
          </DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name, e.g. Acme Corp"
        />
        {/* Optional, and empty is a real answer: this client's todos are then
            minted as TODO-1, TODO-2, the way every client's were before a
            prefix was choosable. Changeable afterwards from the client's own
            page — nothing here is a decision anyone is stuck with. */}
        <Input
          value={todoPrefix}
          maxLength={8}
          spellCheck={false}
          onChange={(e) => setTodoPrefix(e.target.value.toUpperCase())}
          placeholder="Todo prefix, e.g. ACME — optional"
          className="font-mono"
        />
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving || !name.trim()}>
            {saving ? "Creating…" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
