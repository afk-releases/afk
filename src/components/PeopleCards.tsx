"use client";

import { useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { ArrowRight, Ellipsis, Pencil, Plus, Trash2, UserPlus } from "lucide-react";
import { APPROVER_GROUPS, ROLE_OR_GROUP_LABEL, SCOPE_ROLES, type RoleOrGroup } from "@/lib/domain/delivery-chains";
import { failureWords, useDetail } from "@/lib/client-data";
import type { GroupsPayload, PeoplePayload, PersonRowView, RoleFrom } from "@/lib/people-view";
import type { RoleSource } from "@/lib/roles";
import { settingsHref } from "@/lib/scope";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import Card from "./SettingsCard";
import Loading, { ReadFailed } from "./Loading";
import { PersonAvatar } from "./PersonAvatar";
import { useSettingsScope } from "./SettingsScope";
import { roleScopeOfKey } from "./SightProvider";
import { useWrite, type Sender } from "./useWrite";
import { failureOf } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { DefaultOwnerAt } from "./DefaultOwnerRow";
import { NOT_SIGNED_IN } from "@/lib/guest-words";

/**
 * Roles at a scope in Settings (AFK-1037), as *Settings at All clients* and
 * *Settings at a product* drew them on the multi-user design:
 *
 * - **People**, at every level: each person with their role here and where
 *   it came from (a provider group, a level above, the hub's chart, this
 *   Mac, or added here by a named person). An Admin of the scope gets
 *   *Add person…* and each row's ⋯; a row whose role comes only from the
 *   chart or a provider offers no Remove, since afk didn't give it. At a
 *   product on a hub it opens with the *Default owner* row (AFK-13838).
 * - **Approvers**, at a client and a product, read-only: who is in each
 *   approver group here, linking up to where groups are mapped.
 * - **⟨Provider⟩ groups**, at All clients on a hub: each group or app-role
 *   value and the role it gives at a scope. Only an Admin at All clients
 *   edits it.
 *
 * On a Mac the one person holds every role, so the cards are read-only and
 * there is no groups card.
 */

const ROLE_ITEMS: Record<string, string> = Object.fromEntries(
  [...SCOPE_ROLES, ...APPROVER_GROUPS].map((r) => [r, ROLE_OR_GROUP_LABEL[r]]),
);

/** The roles a scope's picker offers: Guest only at a client, where alone it is held (AFK-14304). */
export function roleItemsAt(scopeKey: string): Record<string, string> {
  return scopeKey.startsWith("client:") ? ROLE_ITEMS : Object.fromEntries(Object.entries(ROLE_ITEMS).filter(([r]) => r !== "guest"));
}

/** Guest's line under the picker, as AFK-14150's plan words it (*Written, not drawn*). */
export const GUEST_LINE = "Sees and acts on only what’s addressed to them: their teams, Asks assigned to them, and questions that name them.";

/** A source, as a row's From names it. */
function SourceText({ source, provider }: { source: RoleSource; provider: string | null }) {
  switch (source.kind) {
    case "chart":
      return <>the hub&rsquo;s chart</>;
    case "mac":
      return <>this Mac</>;
    case "provider":
      return (
        <>
          {provider ?? "Provider"} group <code className="font-mono">{source.group}</code>
        </>
      );
    case "grant":
      return (
        <>
          added by {source.by?.name ?? "someone in afk"}, {format(new Date(source.at), "d MMM")}
        </>
      );
    case "fixture":
      return <>afk, on this fixture board</>;
  }
}

function From({ from, provider }: { from: RoleFrom; provider: string | null }) {
  return (
    <span className="min-w-0 max-w-full text-xs wrap-anywhere text-muted-foreground lg:truncate">
      {from.scope} · <SourceText source={from.source} provider={provider} />
    </span>
  );
}

/** At All clients: what a person holds, as one line. */
function holdsLine(row: PersonRowView): string {
  const parts = row.holds.map((h) =>
    (SCOPE_ROLES as readonly string[]).includes(h.role)
      ? `${ROLE_OR_GROUP_LABEL[h.role]} at ${h.scope}`
      : h.scope === "All clients"
        ? ROLE_OR_GROUP_LABEL[h.role]
        : `${ROLE_OR_GROUP_LABEL[h.role]} at ${h.scope}`,
  );
  // Admin, Member or Viewer anywhere is what lets a person in; an approver group alone doesn't.
  if (!row.holds.some((h) => (SCOPE_ROLES as readonly string[]).includes(h.role))) parts.push(parts.length ? "no role" : "No role");
  return parts.join(" · ");
}

/** The People card at a level. `name` is the client's or product's, for the line under the title. */
export function PeopleCard({ scopeKey, name }: { scopeKey: string; name?: string }) {
  const { data, failure, refresh } = useDetail<PeoplePayload>(`/api/people?scope=${encodeURIComponent(scopeKey)}`);
  const [dialog, setDialog] = useState<{ row: PersonRowView | null } | null>(null);
  const all = scopeKey === "all";
  const count = data?.people.length;
  // The scope's Admin, at the scope the body names, as the routes' needs say; each grant's id is given at the press.
  const grant = useWrite("POST", "/api/people/grants", roleScopeOfKey(scopeKey));
  const ungrant = useWrite("DELETE", "/api/people/grants/grant", roleScopeOfKey(scopeKey));
  const edits = !!data?.canEdit && grant !== null && ungrant !== null;

  // The person whose removal is out (AFK-4644): their row reads Removing… in place of its menu until afk answers.
  const [removing, setRemoving] = useState<string | null>(null);
  // The last Remove's failure, by the person it named: it reads on their row (AFK-11246).
  const [failed, setFailed] = useState<Record<string, string | null>>({});
  // Taking back a Guest seat named before its first sign-in (AFK-14304), the entry's id given at the press.
  const untake = useWrite("DELETE", "/api/people/pending/entry", roleScopeOfKey(scopeKey));
  async function takeBack(row: PersonRowView) {
    if (!row.pendingGuest || !untake) return;
    setRemoving(row.person.id);
    setFailed({});
    try {
      const res = await untake({ url: `/api/people/pending/${encodeURIComponent(row.pendingGuest.id)}` });
      setFailed({ [row.person.id]: failureOf(`Could not take back ${row.person.name}’s Guest seat`, res) });
      await refresh();
    } finally {
      setRemoving(null);
    }
  }
  async function remove(row: PersonRowView) {
    if (!row.grantHere || !ungrant) return;
    setRemoving(row.person.id);
    setFailed({});
    try {
      const res = await ungrant({ url: `/api/people/grants/${encodeURIComponent(row.grantHere.id)}` });
      setFailed({ [row.person.id]: failureOf(`Could not remove ${row.person.name}`, res) });
      await refresh();
    } finally {
      setRemoving(null);
    }
  }

  return (
    <Card
      id="people"
      section="People"
      label={count !== undefined ? `People · ${count}` : "People"}
      action={
        edits && !data?.locked && (
          <Button size="sm" variant="outline" data-usage="Add a person" onClick={() => setDialog({ row: null })}>
            <UserPlus />
            Add person…
          </Button>
        )
      }
    >
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {!data.hub
              ? "On a Mac there is one person, who holds every role."
              : all
                ? "Everyone who has signed in, and the roles they hold now. A person appears here at their first sign-in."
                : `Who can see ${name ?? "this"}, and who can steer its sessions. Roles from ${data.provider ?? "the provider"} come with each sign-in. A role added here is recorded with who added it.`}
            {data.locked && ` Roles from ${data.provider ?? "the provider"} only is on, so afk adds no roles of its own, and the ones it added don't count.`}
          </p>
          <DefaultOwnerAt scopeKey={scopeKey} name={name} payload={data} onChanged={refresh} />
          {data.people.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nobody holds a role here yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.people.map((row) => (
                <li key={row.person.id} className="flex min-h-11 items-center gap-2.5 py-1.5">
                  <PersonAvatar name={row.person.name} id={row.pending ? null : row.person.id} size="sm" />
                  {/* Below lg the name sits over the rest, which wraps (AFK-8386); from lg each wrapper is `contents`, so the desk's columns stand. */}
                  <span className="flex min-w-0 flex-1 flex-col lg:contents">
                    <span className="truncate text-sm lg:w-40 lg:shrink-0">{row.person.name}</span>
                    {all ? (
                      <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground lg:flex-1 lg:truncate">{holdsLine(row)}</span>
                    ) : (
                      <span className="min-w-0 text-xs wrap-anywhere lg:contents">
                        <span className="lg:w-20 lg:shrink-0 lg:text-sm">{row.role ? ROLE_OR_GROUP_LABEL[row.role.role] : ""}</span>
                        {row.role && <span className="text-muted-foreground lg:hidden"> · </span>}
                        <span className="lg:flex lg:min-w-0 lg:flex-1">
                          {row.pendingGuest ? <PendingFrom pending={row.pendingGuest} /> : row.role && <From from={row.role.from} provider={data.provider} />}
                        </span>
                      </span>
                    )}
                    <PressRefusal as="span" line={failed[row.person.id]} className="lg:max-w-48 lg:shrink-0" />
                  </span>
                  {all && <LastSeen row={row} />}
                  <RowEnd row={row} removing={removing === row.person.id} edits={edits} onTakeBack={() => takeBack(row)} onRole={() => setDialog({ row })} onRemove={() => remove(row)} />
                </li>
              ))}
            </ul>
          )}
          {dialog && grant && (
            <RoleDialog
              send={grant}
              scopeKey={scopeKey}
              where={all ? "All clients" : (name ?? "here")}
              payload={data}
              row={dialog.row}
              onClose={() => setDialog(null)}
              onDone={async () => {
                await refresh();
                setDialog(null);
              }}
            />
          )}
        </>
      )}
    </Card>
  );
}

/** When a person was last seen, at All clients: never for the fixture's people, and not yet for one named before their first sign-in. */
function LastSeen({ row }: { row: PersonRowView }) {
  const seen = row.fixture ? "Never signs in" : row.pending || !row.person.lastSeenAt ? "Hasn’t signed in" : `${formatDistanceToNowStrict(new Date(row.person.lastSeenAt))} ago`;
  return <span className="hidden shrink-0 text-2xs text-muted-foreground sm:inline">{seen}</span>;
}

/** A row's end: Removing… while it goes, a pending Guest's menu, a person's menu, or the column's room. */
function RowEnd({ row, removing, edits, onTakeBack, onRole, onRemove }: { row: PersonRowView; removing: boolean; edits: boolean; onTakeBack: () => void; onRole: () => void; onRemove: () => void }) {
  if (removing)
    return (
      <span role="status" className="shrink-0 text-xs text-muted-foreground">
        Removing…
      </span>
    );
  if (!edits) return <span className="hidden w-6 shrink-0 lg:block" />;
  if (row.pendingGuest) return <PendingMenu row={row} onTakeBack={onTakeBack} />;
  // Nobody named before sign-in or of the fixture's has a role here to change.
  const fixed = row.pending || row.fixture;
  return fixed ? <span className="hidden w-6 shrink-0 lg:block" /> : <RowMenu row={row} onRole={onRole} onRemove={onRemove} />;
}

/** A Guest named before their first sign-in: "hasn't signed in yet", and the team it names them for (AFK-14304). */
function PendingFrom({ pending }: { pending: NonNullable<PersonRowView["pendingGuest"]> }) {
  return (
    <span className="min-w-0 max-w-full text-xs wrap-anywhere text-muted-foreground lg:truncate">
      {NOT_SIGNED_IN} · {pending.asHolder ? "holder" : "one of the people"} of {pending.team}
    </span>
  );
}

/** Take back, on a Guest named before their first sign-in: the entry goes, and nobody who signs in with the address gets the seat. */
function PendingMenu({ row, onTakeBack }: { row: PersonRowView; onTakeBack: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${row.person.name}`}
            aria-label={`More for ${row.person.name}`}
            data-usage="More for a person not in afk yet"
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={onTakeBack}>
          <Trash2 />
          Take back the Guest seat
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RowMenu({ row, onRole, onRemove }: { row: PersonRowView; onRole: () => void; onRemove: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${row.person.name}`}
            aria-label={`More for ${row.person.name}`}
            data-usage="More for a person"
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {row.grantHere ? (
          <>
            <DropdownMenuItem onClick={onRole}>
              <Pencil />
              Change role…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onRemove}>
              <Trash2 />
              Remove from here
            </DropdownMenuItem>
          </>
        ) : (
          <DropdownMenuItem onClick={onRole}>
            <Plus />
            Give a role here…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Add person…, Give a role here… and Change role…: a person and a role at this scope. */
function RoleDialog({
  send,
  scopeKey,
  where,
  payload,
  row,
  onClose,
  onDone,
}: {
  send: Sender;
  scopeKey: string;
  where: string;
  payload: PeoplePayload;
  row: PersonRowView | null;
  onClose: () => void;
  /** Resolves once the card has read the role back, so the press's word stands until then. */
  onDone: () => Promise<unknown>;
}) {
  const changing = !!row?.grantHere;
  const [personId, setPersonId] = useState<string>(row?.person.id ?? "");
  const [role, setRole] = useState<string>(row?.grantHere?.role ?? "member");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const people = Object.fromEntries(payload.candidates.map((p) => [p.id, p.email ? `${p.name} · ${p.email}` : p.name]));
  const items = roleItemsAt(scopeKey);

  async function save() {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>({
      body: { personId, scope: scopeKey, role, ...(row?.grantHere ? { replaces: row.grantHere.id } : {}) },
    });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onDone();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{row ? `${changing ? "Change" : "Give"} ${row.person.name}’s role at ${where}` : `Add a person at ${where}`}</DialogTitle>
          <DialogDescription>
            {row?.chart
              ? "The hub’s chart makes them an Admin at All clients whatever is given here."
              : "Recorded with your name. Only people who have signed in once are listed; a role from a provider group comes with their sign-in instead."}
          </DialogDescription>
        </DialogHeader>
        {!row && (
          <div className="flex flex-col gap-1">
            <Label className="text-xs text-muted-foreground">Person</Label>
            <Select items={people} value={personId} onValueChange={(v) => setPersonId(v as string)}>
              <SelectTrigger className="w-full" aria-label="Person">
                <SelectValue placeholder="Choose a person" />
              </SelectTrigger>
              <SelectContent>
                {payload.candidates.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {people[p.id]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">Role</Label>
          <Select items={items} value={role} onValueChange={(v) => setRole(v as string)}>
            <SelectTrigger className="w-full" aria-label="Role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(items).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {role === "guest" && <p className="text-xs text-muted-foreground">{GUEST_LINE}</p>}
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !personId} focusableWhenDisabled>
            {changing ? (busy ? "Changing…" : "Change role") : row ? (busy ? "Giving…" : "Give role") : busy ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The Approvers card at a client or a product: who is in each group here, read-only. */
export function ApproversCard({ scopeKey, name }: { scopeKey: string; name: string }) {
  const scope = useSettingsScope();
  const { data, failure } = useDetail<PeoplePayload>(`/api/people?scope=${encodeURIComponent(scopeKey)}`);
  return (
    <Card
      id="approvers"
      label="Approvers"
      action={
        data?.hub && (
          <Link href={settingsHref(scope, "all", "provider-groups")} className="-my-3 flex min-h-11 items-center gap-1 text-xs text-primary hover:underline lg:my-0 lg:min-h-0">
            Set at All clients
            <ArrowRight className="size-3" />
          </Link>
        )
      }
    >
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            Who may approve a delivery to prd, a change to the Ops policy, and a change to a guardrail on {name}.
          </p>
          <ul className="divide-y divide-border">
            {data.approvers.map((a) => (
              // Below lg the From lines take a line of their own beneath, and wrap (AFK-8386).
              <li key={a.group} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 lg:flex-nowrap">
                <span className="flex min-w-0 flex-1 flex-col lg:w-44 lg:flex-none lg:shrink-0">
                  <span className="text-sm">{ROLE_OR_GROUP_LABEL[a.group]}s</span>
                  <span className="text-2xs wrap-anywhere text-muted-foreground lg:truncate">
                    {a.members.length ? a.members.map((m) => m.name).join(", ") : "Nobody yet"}
                  </span>
                </span>
                <span className="flex shrink-0 -space-x-1.5">
                  {a.members.slice(0, 4).map((m) => (
                    <PersonAvatar key={m.id} name={m.name} id={m.id} size="sm" />
                  ))}
                </span>
                <span className="flex min-w-0 basis-full flex-col items-start lg:flex-1 lg:basis-auto lg:items-end">
                  {[...new Map(a.members.map((m) => [`${m.from.scope} ${JSON.stringify(m.from.source)}`, m.from])).values()].map((from, i) => (
                    <From key={i} from={from} provider={data.provider} />
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

/** The *⟨Provider⟩ groups* card at All clients, on a hub. */
export function ProviderGroupsCard() {
  const { data, failure, refresh } = useDetail<GroupsPayload>("/api/provider-groups");
  const { data: people, failure: peopleFailure } = useDetail<PeoplePayload>("/api/people?scope=all");
  const [adding, setAdding] = useState(false);
  // An Admin's at All clients, as the routes' needs say; each mapping's id is given at the press.
  const map = useWrite("POST", "/api/provider-groups", { kind: "all" });
  const unmap = useWrite("DELETE", "/api/provider-groups/group", { kind: "all" });
  // The mapping whose removal is out (AFK-4644): its row reads Removing… in place of its menu until afk answers.
  const [removing, setRemoving] = useState<string | null>(null);
  // The last Remove's failure, by the mapping it named: it reads on its row (AFK-11246).
  const [removeFailed, setRemoveFailed] = useState<Record<string, string | null>>({});
  // A first read that failed says so where the card goes, named for the
  // provider once a read has given it (AFK-9161).
  const failed = failure ?? peopleFailure;
  if (failed !== null) return <ReadFailed failure={failed} name={data ? `${data.provider} groups` : "The identity provider's groups"} />;
  // A Mac has no identity provider to map.
  if (!people?.hub || !data) return null;

  async function remove(id: string, value: string) {
    if (!unmap) return;
    setRemoving(id);
    setRemoveFailed({});
    try {
      const res = await unmap({ url: `/api/provider-groups/${encodeURIComponent(id)}` });
      setRemoveFailed({ [id]: failureOf(`Could not remove ${value}`, res) });
      await refresh();
    } finally {
      setRemoving(null);
    }
  }

  return (
    <Card
      id="provider-groups"
      section={`${data.provider} groups`}
      label={`${data.provider} groups · ${data.mappings.length}`}
      action={
        data.canEdit && map && (
          <Button size="sm" variant="ghost" className="text-primary" data-usage="Map a provider group" onClick={() => setAdding(true)}>
            <Plus />
            Group
          </Button>
        )
      }
    >
      <p className="text-xs text-muted-foreground">
        Each group a person is in gives them a role when they sign in. Who is in each group is managed in {data.provider}.
      </p>
      {data.mappings.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No groups mapped yet. Until one is, only the hub&rsquo;s chart Admins and roles added in afk count.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {data.mappings.map((m) => (
            <li key={m.id} className="flex min-h-10 items-center gap-3 py-1.5">
              {/* Below lg the id sits over the role, both wrapping (AFK-8386); from lg each wrapper is `contents`, so the desk's columns stand. */}
              <span className="flex min-w-0 flex-1 flex-col lg:contents">
                <code className="font-mono text-xs wrap-anywhere lg:w-64 lg:shrink-0 lg:truncate">{m.value}</code>
                <span className="text-sm wrap-anywhere lg:contents">
                  <ArrowRight className="mr-1 inline size-3.5 shrink-0 align-[-2px] text-muted-foreground lg:mr-0" />
                  <span className="lg:min-w-0 lg:flex-1 lg:truncate">
                    {ROLE_OR_GROUP_LABEL[m.role]} <span className="text-muted-foreground">at {m.scopeLabel}</span>
                  </span>
                </span>
                <PressRefusal as="span" line={removeFailed[m.id]} className="lg:max-w-48 lg:shrink-0" />
              </span>
              {removing === m.id ? (
                <span role="status" className="shrink-0 text-xs text-muted-foreground">
                  Removing…
                </span>
              ) : data.canEdit && unmap ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title={`More for ${m.value}`}
                        aria-label={`More for ${m.value}`}
                        data-usage="More for a provider group"
                        className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                      />
                    }
                  >
                    <Ellipsis />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => remove(m.id, m.value)}>
                      <Trash2 />
                      Remove
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="hidden w-6 shrink-0 lg:block" />
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && map && (
        <GroupDialog
          send={map}
          payload={data}
          onClose={() => setAdding(false)}
          onDone={async () => {
            await refresh();
            setAdding(false);
          }}
        />
      )}
    </Card>
  );
}

function GroupDialog({ send, payload, onClose, onDone }: { send: Sender; payload: GroupsPayload; onClose: () => void; onDone: () => Promise<unknown> }) {
  const [value, setValue] = useState("");
  const [role, setRole] = useState<RoleOrGroup>("member");
  const [scope, setScope] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scopes = Object.fromEntries(payload.scopes.map((s) => [s.key, s.label]));

  async function save() {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>({ body: { value, role, scope } });
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onDone();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Map a {payload.provider} group</DialogTitle>
          <DialogDescription>
            Everyone in it holds this role from their next sign-in, or at once where their last sign-in already included the group.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <Label htmlFor="group-value" className="text-xs text-muted-foreground">
            Group or app-role value, as it appears in the ID token
          </Label>
          <Input id="group-value" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="afk-admins" className="font-mono" />
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">Role</Label>
          <Select items={ROLE_ITEMS} value={role} onValueChange={(v) => setRole(v as RoleOrGroup)}>
            <SelectTrigger className="w-full" aria-label="Role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(ROLE_ITEMS).map(([v, label]) => (
                <SelectItem key={v} value={v}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">At</Label>
          <Select items={scopes} value={scope} onValueChange={(v) => setScope(v as string)}>
            <SelectTrigger className="w-full" aria-label="At">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {payload.scopes.map((s) => (
                <SelectItem key={s.key} value={s.key} className={s.kind === "product" ? "pl-5" : undefined}>
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !value.trim()} focusableWhenDisabled>
            {busy ? "Mapping…" : "Map group"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
