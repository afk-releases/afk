"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Ellipsis, FileKey, PenLine, Trash2 } from "lucide-react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { CREDENTIAL_JOB_LABEL, type CredentialView } from "@/lib/domain/credentials";
import { useDetail } from "@/lib/client-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import CredentialDialog, { type CredentialDialogMode } from "./CredentialDialog";
import Loading from "./Loading";

/**
 * The credentials an owner's sessions are handed at spawn, by job (AFK-438):
 * a product's and a client's each in its Settings (AFK-607, AFK-980), where each
 * reaches its jobs on every product the client owns. Each row says what it
 * reaches (its jobs, and on a product the todos whose Dos and their Verifies alone it reaches,
 * AFK-1780) and when its file was written, never what it holds or where, and
 * reads Retired once every todo it names has closed (AFK-11139), until a
 * change of reach names an open one. Its
 * own fetch, as Settings' accounts card does, because nothing else on either
 * page needs it.
 *
 * `frame` puts it in the page's own idiom: it is handed the count, the
 * `+ Credential` control and the rows, and on a product the client's
 * credentials the route answers beside its own.
 */
export default function Credentials({
  base,
  frame,
}: {
  /** The owner's credentials route, e.g. `/api/products/<id>/credentials`. */
  base: string;
  frame: (parts: {
    count: number | null;
    add: React.ReactNode;
    rows: React.ReactNode;
    client: CredentialView[] | null;
  }) => React.ReactNode;
}) {
  const { data, setData, failure } = useDetail<{ credentials: CredentialView[]; client?: CredentialView[] }>(base);
  const [dialog, setDialog] = useState<CredentialDialogMode | null>(null);
  const credentials = data?.credentials ?? null;
  return (
    <>
      {frame({
        count: credentials?.length ?? null,
        client: data?.client ?? null,
        add: (
          <Button variant="link" size="sm" className="text-xs" onClick={() => setDialog({ kind: "add" })}>
            + Credential
          </Button>
        ),
        rows: !credentials ? (
          <Loading failure={failure} />
        ) : (
          credentials.map((credential) => (
            <CredentialRow
              key={credential.id}
              credential={credential}
              onJobs={() => setDialog({ kind: "jobs", credential })}
              onReplace={() => setDialog({ kind: "content", credential })}
              onRemove={() => setDialog({ kind: "remove", credential })}
            />
          ))
        ),
      })}
      {dialog && (
        <CredentialDialog
          base={base}
          mode={dialog}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            // A change answers with the owner's own list; the client's stays as it was.
            setData((prev) => ({ ...prev, credentials: next }));
            setDialog(null);
          }}
        />
      )}
    </>
  );
}

function CredentialRow({
  credential,
  onJobs,
  onReplace,
  onRemove,
}: {
  credential: CredentialView;
  onJobs: () => void;
  onReplace: () => void;
  onRemove: () => void;
}) {
  return (
    <div>
      <div className="flex min-h-8 items-center gap-2.5">
        <span className="min-w-0 truncate font-mono text-sm">{credential.envVar}</span>
        {credential.retired && (
          <Badge className="border border-border bg-transparent text-muted-foreground">Retired</Badge>
        )}
        <span className="ml-auto">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={`More for ${credential.envVar}`}
                  aria-label={`More for ${credential.envVar}`}
                  className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                />
              }
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={onJobs}>
                <PenLine />
                Change reach
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onReplace}>
                <FileKey />
                Replace file
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={onRemove}>
                <Trash2 />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      <p className="truncate text-2xs text-muted-foreground">
        {reach(credential)} · written{" "}
        {formatDistanceToNowStrict(new Date(credential.writtenAt), { addSuffix: true })}
      </p>
    </div>
  );
}

/**
 * What a credential reaches, as its row says: its jobs, and the todos whose Dos and their Verifies alone it reaches (AFK-1780, AFK-1893).
 * A retired one reaches nothing, so it says which todos it was for, all closed (AFK-11139).
 */
function reach(credential: CredentialView): string {
  const jobs = credential.jobs.map((job) => CREDENTIAL_JOB_LABEL[job]).join(", ");
  if (credential.retired) return `${jobs} on ${credential.todos.join(", ")}, ${credential.todos.length === 1 ? "closed" : "all closed"}`;
  return credential.todos.length > 0 ? `${jobs} on ${credential.todos.join(", ")}` : jobs;
}

/**
 * A client's credentials as its product's card shows them (AFK-607): they
 * reach this product's sessions too, so a job's whole grant is readable here,
 * but they are changed on the client's Settings tab. Closed by default, one
 * line saying what they are.
 */
export function InheritedCredentials({
  clientHref,
  clientName,
  credentials,
}: {
  /** The client's Settings tab, where they are edited. */
  clientHref: string;
  clientName: string;
  credentials: CredentialView[];
}) {
  const [open, setOpen] = useState(false);
  const editLink = (
    <Link
      href={clientHref}
      className="-my-2 ml-auto inline-flex min-h-11 shrink-0 items-center text-xs font-medium text-primary hover:underline lg:my-0 lg:min-h-0"
    >
      Edit on the client
    </Link>
  );
  return (
    <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex min-w-0 items-center gap-2">
        {credentials.length === 0 ? (
          <span className="text-xs font-medium text-muted-foreground">From {clientName} · 0</span>
        ) : (
          <Button
            variant="ghost"
            size="xs"
            aria-expanded={open}
            className="-ml-1.5 shrink-0 pl-1.5 text-muted-foreground"
            onClick={() => setOpen((o) => !o)}
          >
            {open ? <ChevronDown /> : <ChevronRight />}
            From {clientName} · {credentials.length}
          </Button>
        )}
        {credentials.length > 0 && !open ? (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
            {credentials.map((c) => c.envVar).join(" · ")}
          </span>
        ) : (
          editLink
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-1.5 pl-4.5">
          {credentials.map((credential) => (
            <div key={credential.id}>
              <p className="truncate font-mono text-sm">{credential.envVar}</p>
              <p className="truncate text-2xs text-muted-foreground">
                {reach(credential)} · written{" "}
                {formatDistanceToNowStrict(new Date(credential.writtenAt), { addSuffix: true })}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
