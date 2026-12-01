"use client";

import { useRef, useState } from "react";
import { CREDENTIAL_JOBS, CREDENTIAL_JOB_LABEL, type CredentialJob, type CredentialView } from "@/lib/domain/credentials";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

/**
 * The one dialog behind every change to a product's or a client's credential
 * (AFK-438, AFK-607): adding one (a variable, its jobs and the file), changing
 * which jobs it reaches, and on a product which todos' Dos and their Verifies alone (AFK-1780, AFK-1893),
 * replacing its file, and removing it.
 * `AccountDialog`'s anatomy.
 *
 * The file is pasted or chosen, and never filled back in: afk does not send
 * a credential to a browser, so a replaced one is given fresh.
 */
export type CredentialDialogMode =
  | { kind: "add" }
  | { kind: "jobs"; credential: CredentialView }
  | { kind: "content"; credential: CredentialView }
  | { kind: "remove"; credential: CredentialView };

const COPY = {
  add: {
    title: "Add a credential",
    description:
      "A file handed to the sessions you pick, as an environment variable naming it, e.g. KUBECONFIG. afk stores it in a file only you can read and never shows it again. Sessions already running don't get it until they are revived.",
    save: "Add",
    saving: "Adding…",
  },
  jobs: {
    title: "Change reach",
    description: "Which sessions are handed this file. Each one gets it at the next start or revival.",
    save: "Save",
    saving: "Saving…",
  },
  content: {
    title: "Replace file",
    description:
      "The next session to start is handed the new file. Sessions already running keep reading the same path, so they see it too.",
    save: "Replace",
    saving: "Replacing…",
  },
  remove: {
    title: "Remove credential",
    description:
      "afk deletes the file. Sessions that had it get whatever their login shell sets from their next start, and a running one loses the file at once.",
    save: "Remove",
    saving: "Removing…",
  },
};

export default function CredentialDialog({
  base,
  mode,
  onClose,
  onSaved,
}: {
  /** The owner's credentials route: a product's or a client's (AFK-607). */
  base: string;
  mode: CredentialDialogMode;
  onClose: () => void;
  onSaved: (credentials: CredentialView[]) => void;
}) {
  // The owner's Admin writes it, at the product or client the route names.
  const [, owners, ownerId] = base.split("/").filter(Boolean).slice(0, 3);
  const at = { kind: owners === "products" ? "product" : "client", id: decodeURIComponent(ownerId) } as const;
  const one = mode.kind === "add" ? base : `${base}/${encodeURIComponent(mode.credential.id)}`;
  const send = useWrite(mode.kind === "add" ? "POST" : mode.kind === "remove" ? "DELETE" : "PATCH", one, at);
  const [envVar, setEnvVar] = useState("");
  const [jobs, setJobs] = useState<CredentialJob[]>(mode.kind === "jobs" ? mode.credential.jobs : []);
  // Only a product's credential names todos, its own (AFK-1780).
  const namesTodos = base.startsWith("/api/products/");
  const [todos, setTodos] = useState(mode.kind === "jobs" ? mode.credential.todos.join(", ") : "");
  const [content, setContent] = useState("");
  // A chosen file is held, not shown: its name stands in for its contents.
  const [chosen, setChosen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const copy = COPY[mode.kind];
  const asksVar = mode.kind === "add";
  const asksJobs = mode.kind === "add" || mode.kind === "jobs";
  const asksContent = mode.kind === "add" || mode.kind === "content";
  const ready =
    (!asksVar || envVar.trim()) && (!asksJobs || jobs.length > 0) && (!asksContent || content.trim());

  function toggle(job: CredentialJob, on: boolean) {
    setJobs((current) => (on ? [...current, job] : current.filter((j) => j !== job)));
  }

  async function choose(file: File | undefined) {
    if (!file) return;
    setContent(await file.text());
    setChosen(file.name);
  }

  async function save() {
    if (!send) return;
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; credentials: CredentialView[] }>({
      body: {
        ...(asksVar ? { envVar: envVar.trim() } : {}),
        ...(asksJobs ? { jobs } : {}),
        ...(asksJobs && namesTodos ? { todos: todos.split(/[\s,]+/).filter(Boolean) } : {}),
        ...(asksContent ? { content } : {}),
      },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    onSaved(res.data.credentials);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {copy.title}
            {mode.kind !== "add" && (
              <>
                {" · "}
                <span className="font-mono">{mode.credential.envVar}</span>
              </>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs">{copy.description}</DialogDescription>
        </DialogHeader>
        {asksVar && (
          <Input
            autoFocus
            value={envVar}
            maxLength={64}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setEnvVar(e.target.value)}
            placeholder="Variable, e.g. KUBECONFIG"
            className="font-mono"
          />
        )}
        {asksJobs && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-xs text-muted-foreground">Handed to</legend>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2">
              {CREDENTIAL_JOBS.map((job) => (
                <label key={job} className="flex items-center gap-2 text-sm text-foreground">
                  <Checkbox checked={jobs.includes(job)} onCheckedChange={(c) => toggle(job, c === true)} />
                  {CREDENTIAL_JOB_LABEL[job]}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {asksJobs && namesTodos && (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              Only for the Dos on these todos, and their Verifies. Leave it blank for every session of the jobs above.
            </span>
            <Input
              value={todos}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setTodos(e.target.value)}
              placeholder="Todos, e.g. AFK-12, AFK-15"
              className="font-mono"
            />
          </label>
        )}
        {asksContent &&
          (chosen ? (
            <div className="flex min-h-8 items-center gap-2 text-sm">
              <span className="min-w-0 truncate font-mono text-xs">{chosen}</span>
              <Button
                variant="link"
                size="sm"
                className="ml-auto text-xs"
                onClick={() => {
                  setChosen(null);
                  setContent("");
                }}
              >
                Clear
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Textarea
                autoFocus={!asksVar}
                value={content}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setContent(e.target.value)}
                placeholder="Paste the file's contents"
                className="max-h-48 min-h-24 font-mono"
              />
              <Button
                variant="link"
                size="sm"
                className="self-start px-0 text-xs"
                onClick={() => fileInput.current?.click()}
              >
                Or choose a file…
              </Button>
              <input
                ref={fileInput}
                type="file"
                hidden
                onChange={(e) => choose(e.target.files?.[0])}
              />
            </div>
          ))}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={mode.kind === "remove" ? "destructive" : "default"}
            onClick={save}
            disabled={saving || !ready || !send}
          >
            {saving ? copy.saving : copy.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
