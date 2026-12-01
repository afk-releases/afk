"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { Client } from "@/lib/domain/clients";
import type { Product } from "@/lib/domain/products";
import { useDetail } from "@/lib/client-data";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import Loading, { ReadFailed } from "./Loading";
import type { Sender } from "./useWrite";
import PressRefusal from "./PressRefusal";
import WhoRunsIt, { type Runner } from "./WhoRunsIt";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * One dialog for a product: name, goals, client — goals are optional because a
 * session can grill them later, and the client picker is absent entirely
 * when the dialog is opened from a client's own page, which is the ordinary
 * route.
 *
 * Creation scaffolds the workspace server-side (a `git init` on disk), so
 * this can take a moment and the button says so.
 *
 * It asks who runs the product (AFK-2647). afk is this dialog as it always
 * was. Another team takes no goals, and continues on a page of its own,
 * `/c/<slug>/products/new`, since where such a product lives is a set of
 * connections, each with a check.
 */
export default function NewProductDialog({
  send,
  clientId,
  name: initialName = "",
  onClose,
  onCreated,
}: {
  /** Its opener's sender for `POST /api/products`. */
  send: Sender;
  /** Fixed when opened from a client's page; omitted, the dialog asks. */
  clientId?: string;
  /** The name already typed, where the page for another team's product sent it back here. */
  name?: string;
  onClose: () => void;
  onCreated: (product: Product) => void;
}) {
  const [name, setName] = useState(initialName);
  const [runner, setRunner] = useState<Runner>("afk");
  const router = useRouter();
  const [ask, setAsk] = useState("");
  const { data, failure } = useDetail<{ clients: Client[] }>("/api/clients", { pollMs: null });
  const clients = data?.clients ?? [];
  const [picked, setPicked] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Personal is the default home, and a picker nobody touched should still be
  // a valid answer.
  const chosen = clientId ?? picked ?? "";
  const effective = chosen || "personal";

  async function save() {
    if (runner === "team") {
      const slug = clients.find((c) => c.id === effective)?.slug;
      if (!slug) return;
      router.push(`/c/${encodeURIComponent(slug)}/products/new?name=${encodeURIComponent(name.trim())}`);
      return;
    }
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; product: Product }>({
      body: { name: name.trim(), ask, clientId: effective },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    onCreated(res.data.product);
  }

  const clientItems = Object.fromEntries(clients.map((c) => [c.id, c.name]));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>New product</DialogTitle>
          <DialogDescription className="text-xs">
            A codebase and the unfinished intent behind it: a workspace of repos, a
            ranked todo list, documents. Creating one scaffolds the workspace,
            so the first session can start. A product with nothing in it but
            goals is a brief — that is where work begins.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <Label htmlFor="new-product-name" className="text-xs text-muted-foreground">Name</Label>
          <Input
            id="new-product-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && name.trim() && !saving && save()}
            placeholder="e.g. a code production line"
          />
        </div>
        <WhoRunsIt value={runner} onChange={setRunner} />
        {runner === "afk" && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="new-product-goals" className="text-xs text-muted-foreground">
            Goals — what this must become and the constraints on it. Markdown,
            optional; a session can grill it later.
          </Label>
          <Textarea
            id="new-product-goals"
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
            rows={4}
            className="resize-y font-mono"
          />
        </div>
        )}
        {!clientId && (
          <div className="flex flex-col gap-1">
            <Label className="text-xs text-muted-foreground">Client</Label>
            <Select
              items={clientItems}
              value={effective}
              onValueChange={(v) => setPicked(v as string)}
            >
              <SelectTrigger className="w-full" disabled={!data} aria-label="Client">
                {data ? <SelectValue /> : !failure && <Loading inline />}
              </SelectTrigger>
              <SelectContent>
                {clients.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {/* Beside the select, never in it, where it would read as its value (AFK-4652). */}
            {failure && <ReadFailed failure={failure} name="The clients" className="text-xs" />}
          </div>
        )}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving || !name.trim() || (runner === "team" && !data)}>
            {runner === "team" ? "Continue" : saving ? "Creating…" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
