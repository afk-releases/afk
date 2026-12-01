"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Copy, Minus, Plus } from "lucide-react";
import { type DeclaredToolView, type ProductToolsPayload } from "@/lib/domain/delivery-chains";
import { type Product } from "@/lib/domain/products";
import { productDetailUrl, type ProductDetail, type ProductSpendCeiling } from "@/lib/domain/route-contracts";
import { mutate, useDetail } from "@/lib/client-data";
import { settingsHref } from "@/lib/scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import AllowListCard from "./AllowListCard";
import { ProductClickOpPlatformsCard } from "./ClickOpPlatformsCard";
import ConnectionsCard from "./ConnectionsCard";
import Credentials, { InheritedCredentials } from "./Credentials";
import Loading from "./Loading";
import RefPrefixCard from "./RefPrefixCard";
import Card from "./SettingsCard";
import PoolCard from "./PoolCard";
import ModelsCard from "./ModelsCard";
import { ApproversCard, PeopleCard } from "./PeopleCards";
import { ApprovalsNeededCard } from "./ApprovalsCards";
import { useSettingsScope } from "./SettingsScope";
import { useAppStatus } from "./StatusProvider";
import ToolCalls, { ToolCallChip } from "./ToolCalls";
import PressRefusal from "./PressRefusal";
import { useRecordedPress } from "./useRecordedPress";
import { usePressFailure } from "./usePressFailure";

/**
 * A product's Settings (AFK-980): its ref prefix, spend ceiling,
 * models (AFK-982), people and approvers (AFK-1037), its connections where another team runs it (AFK-2649), credentials, tools (AFK-991), its click-op platforms (AFK-11817), its allow-list (AFK-1006) and Archive, in that order — moved off its Overview,
 * its page header and the header's ⋯ menu. It is `/p/<product>/settings`;
 * what its client hands it down is shown read-only, with a link to the
 * client's tab, where it is edited.
 */
export default function ProductSettings({ productId }: { productId: string }) {
  const scope = useSettingsScope();
  const { data: detail, missing, failure, refresh } = useDetail<ProductDetail>(productDetailUrl(productId));
  // Archive or Restore out: the button reads Archiving… or Restoring… until afk answers (AFK-4644).
  const [archiving, setArchiving] = useState(false);
  // Its refusal reads on the Archive card, under the button (AFK-11246).
  const { failure: archiveFailure, saying } = usePressFailure();

  // Settings shows the not-found page in place of the whole screen (AFK-1236).
  if (missing) return null;
  if (!detail) return <Loading failure={failure} />;

  const { product, client } = detail;
  const clientName = client?.name ?? "its client";
  const clientPrefix = client?.todoPrefix ?? "TODO";
  // The client's tab above this product, where what it hands down is edited.
  const clientHref = (section: string) => settingsHref(scope, "client", section);
  const archive = async () => {
    setArchiving(true);
    try {
      const sent = mutate(`/api/products/${encodeURIComponent(productId)}`, {
        method: "PATCH",
        body: { status: product.status === "archived" ? "active" : "archived" },
      });
      await saying(product.status === "archived" ? "Could not restore it" : "Could not archive it", sent);
      await refresh();
    } finally {
      setArchiving(false);
    }
  };

  return (
    <>
      {/* Its Claude accounts (AFK-2757): Same as its client's pool, or a pool
          of its own, with what a subscription would hold of its work. */}
      <PoolCard
        level={{ kind: "product", id: product.id }}
        name={product.name}
        parent={
          client
            ? { name: client.name, level: { kind: "client", id: client.id }, href: clientHref("model-accounts") }
            : { name: "All clients", level: { kind: "all" }, href: settingsHref(scope, "all", "default-pool") }
        }
        accountsHref={settingsHref(scope, "all", "model-accounts")}
      />

      <RefPrefixCard
        effective={detail.todoPrefix.prefix}
        next={detail.todoPrefix.next}
        help={
          detail.todoPrefix.source === "product"
            ? `${product.name}'s own, in place of ${clientName}'s ${clientPrefix}-. Todos already filed keep their refs.`
            : `${clientName}'s, since ${product.name} sets none of its own. Todos already filed keep their refs.`
        }
      />

      <ProductIdCard product={product} />

      <SpendCeilingCard product={product} ceiling={detail.spendCeiling} onChanged={refresh} />

      {/* What its sessions run on, over its client's and All clients' (AFK-982). */}
      <ModelsCard level={{ kind: "product", id: product.id }} name={product.name} parent={clientName} />

      {/* Who holds a role here and where it came from, and who may approve (AFK-1037). */}
      <PeopleCard scopeKey={`product:${product.id}`} name={product.name} />
      <ApproversCard scopeKey={`product:${product.id}`} name={product.name} />
      <ApprovalsNeededCard scopeKey={`product:${product.id}`} name={product.name} />

      {/* What the product uses of its client's connections (AFK-2649, AFK-9810). */}
      <ConnectionsCard product={product} clientName={clientName} clientHref={clientHref("connections")} />

      <CredentialsCard product={product} clientName={clientName} clientHref={clientHref("credentials")} />

      <ToolsCard product={product} />

      {/* Where a click op may act for it: afk's own, its client's and its own (AFK-11817). */}
      <ProductClickOpPlatformsCard product={product} clientName={clientName} clientHref={clientHref("click-op-platforms")} />

      {/* What its sessions may reach through their cell's egress gateway (AFK-1006). */}
      <AllowListCard product={product} clientHref={clientHref("allow-list")} />

      <ArchiveCard product={product} onArchive={archive} archiving={archiving} failure={archiveFailure} />
    </>
  );
}

/**
 * The tools this product declares (AFK-991), read-only: a session proposes
 * one and the user's yes on its card declares it, so there is nothing to
 * add here. Each says what it runs and where, its arguments with the ones
 * that ask marked, who may call it on each step and as what, and its last
 * call; the recent calls follow, refusals and waiting ones included.
 */
function ToolsCard({ product }: { product: Product }) {
  const { data, failure } = useDetail<ProductToolsPayload>(`/api/products/${encodeURIComponent(product.id)}/tools`);
  const tools = data?.tools ?? [];
  return (
    <Card id="tools" section="Tools" label={tools.length ? `Tools · ${tools.length}` : "Tools"}>
      <p className="text-xs text-muted-foreground">
        Commands afk runs inside what is deployed at {product.name}&rsquo;s delivered steps, and afk&rsquo;s own tools
        run for it, each for the jobs it lists.
        Sessions hold no credentials there, so this is how they act on it besides a delivery. A session proposes a
        tool, and you declare it by accepting the card.
      </p>
      {/* Loading… until /tools answers, never only the lead, and the shared line once it fails (AFK-8506). */}
      {data === null && <Loading failure={failure} name="Tools" />}
      {data && tools.length === 0 && <p className="text-sm text-muted-foreground">None declared.</p>}
      {tools.map((t) => (
        <ToolRow key={t.name} tool={t} />
      ))}
      {data && data.calls.length > 0 && (
        <div className="mt-2 flex flex-col gap-1">
          <h3 className="text-xs font-medium">Recent calls</h3>
          <ToolCalls calls={data.calls} empty="" />
        </div>
      )}
    </Card>
  );
}

function ToolRow({ tool }: { tool: DeclaredToolView }) {
  const last = tool.lastCall;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-semibold">{tool.name}</span>
        {tool.steps.map((s) => (
          <Badge key={s.step} className="border border-border bg-transparent text-muted-foreground">
            {s.step}
          </Badge>
        ))}
      </div>
      <p className="text-xs">{tool.description}</p>
      {tool.afk ? (
        <div className="text-xs text-muted-foreground">
          <p>
            afk&rsquo;s own <span className="font-mono text-foreground">{tool.afk.tool}</span>, run on afk&rsquo;s server
          </p>
          {tool.afk.lines.map((l) => (
            <p key={l} className="break-words">
              {l}
            </p>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Runs <span className="font-mono text-foreground wrap-anywhere">{tool.command}</span> in {tool.workload}
        </p>
      )}
      {tool.args.length === 0 ? (
        <p className="text-xs text-muted-foreground">No arguments.</p>
      ) : (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-xs">
          {tool.args.map((a) => (
            <div key={a.name} className="contents">
              <dt className="font-mono">{a.name}</dt>
              <dd>
                <span className="text-muted-foreground">
                  {a.type === "boolean" ? "yes or no" : a.type === "enum" ? `one of ${a.values?.join(", ")}` : a.type === "integer" ? "a number" : "text"}
                  {a.required ? ", required" : ""} ·{" "}
                </span>
                {a.description}
                {a.ask && <Badge className="ml-1.5 border-0 bg-warning-soft text-warning">Asks you each time</Badge>}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {tool.steps.map((s) => (
        <p key={s.step} className="text-2xs text-muted-foreground">
          On {s.step} by {s.jobs.join(", ")}
          {s.jobs.length === 1 && s.jobs[0] === "Ops manager" ? " only" : ""}
          {s.where ? ` in ${s.where}` : ""},{" "}
          {s.unscoped ? (
            <span className="text-warning">as afk&rsquo;s own access, not scoped</span>
          ) : (
            <>as <span className="font-mono wrap-anywhere">{s.credential}</span></>
          )}
        </p>
      ))}
      {last && (
        <p className="text-2xs text-muted-foreground">
          Last called by{" "}
          {last.href ? (
            <a href={last.href} className="text-primary underline underline-offset-3">
              {last.who}
            </a>
          ) : (
            last.who
          )}{" "}
          on {last.step} <ToolCallChip call={last} />
        </p>
      )}
    </div>
  );
}

/**
 * The files this product's sessions are handed at spawn, by job (AFK-438):
 * a stg-scoped kubeconfig for Do, an ArgoCD token for the ops manager. Its
 * client's card adds to them on every product it owns (AFK-607), shown here
 * read-only so a job's whole grant is on one page; they are edited on the
 * client's tab.
 */
function CredentialsCard({
  product,
  clientName,
  clientHref,
}: {
  product: Product;
  clientName: string;
  clientHref: string;
}) {
  return (
    <Credentials
      base={`/api/products/${encodeURIComponent(product.id)}/credentials`}
      frame={({ count, add, rows, client }) => (
        <Card id="credentials" section="Credentials" label={count ? `Credentials · ${count}` : "Credentials"} action={add}>
          <p className="text-xs text-muted-foreground">
            Files handed to {product.name}&rsquo;s sessions by job, each as an
            environment variable naming it, so a Do can get a staging-only
            kubeconfig and the ops manager its own. A job given none gets
            the environment of its login shell. A missing file stops the session
            starting.
          </p>
          {rows}
          {client && (
            <InheritedCredentials clientHref={clientHref} clientName={clientName} credentials={client} />
          )}
        </Card>
      )}
    />
  );
}

const CEILING_STEP_USD = 10;

/**
 * The weekly spend ceiling (AFK-342): this product's own control for it,
 * the same − n + shape as the Do session cap beside it. No limit — "∞" —
 * until one is set.
 */
function SpendCeilingCard({
  product,
  ceiling,
  onChanged,
}: {
  product: Product;
  ceiling: ProductSpendCeiling;
  /** The read the page starts once afk answers a press: the stepper holds its number until it lands. */
  onChanged: () => unknown;
}) {
  const url = `/api/products/${encodeURIComponent(product.id)}/spend-ceiling`;
  const send = (next: number | null) => mutate(url, { method: "PATCH", body: { capUsd: next } });
  // A press afk only records (AFK-11245): drawn at once, and back to what afk holds on a refusal.
  const ceilingPress = useRecordedPress(ceiling.capUsd, send, "Couldn't change this product's spend ceiling", onChanged);
  const cap = ceilingPress.shown;

  const stepper = (
    <div
      role="group"
      aria-label={`${product.name}'s spend ceiling`}
      className="flex shrink-0 items-center overflow-hidden rounded-md border border-border"
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Lower the ceiling by $${CEILING_STEP_USD}`}
        className="rounded-none text-muted-foreground focus-visible:ring-inset"
        disabled={cap === null}
        onClick={() => cap !== null && ceilingPress.press(cap <= CEILING_STEP_USD ? null : cap - CEILING_STEP_USD)}
      >
        <Minus className="size-3.5" strokeWidth={2.5} />
      </Button>
      <span className="min-w-14 self-stretch flex items-center justify-center border-x border-border font-mono text-sm font-semibold tabular-nums">
        {cap === null ? "∞" : `$${cap}`}
      </span>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Raise the ceiling by $${CEILING_STEP_USD}`}
        className="rounded-none text-muted-foreground focus-visible:ring-inset"
        onClick={() => ceilingPress.press((cap ?? 0) + CEILING_STEP_USD)}
      >
        <Plus className="size-3.5" strokeWidth={2.5} />
      </Button>
    </div>
  );

  return (
    <Card id="spend-ceiling" label="Spend ceiling" action={<span className="sm:hidden">{stepper}</span>}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          What {product.name} may spend in the last 7 days, across every model account.
          At the line the ready sweep starts nothing
          more here; nothing live is stopped. No ceiling until one is set here.
          {cap !== null && (
            <>
              {" "}
              ${Math.round(ceiling.currentReadingUsd ?? 0)} of ${cap} in the last 7 days
              {ceiling.firedCount > 0 &&
                ` · held the sweep back ${ceiling.firedCount} time${ceiling.firedCount === 1 ? "" : "s"}`}
              .
            </>
          )}
        </p>
        <span className="max-sm:hidden">{stepper}</span>
      </div>
      <PressRefusal line={ceilingPress.failure} />
    </Card>
  );
}

/**
 * The product's id (AFK-3787), which its Admin hands to another client's
 * Admin to be given a grant: that client's grant dialog lists only the
 * products its giver sees, so it names any other by an id nobody can guess.
 */
function ProductIdCard({ product }: { product: Product }) {
  const [copied, setCopied] = useState(false);
  return (
    <Card id="product-id" label="Product id">
      <div className="flex flex-wrap items-center gap-2">
        <code className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs break-all">{product.id}</code>
        <Button
          variant="outline"
          size="sm"
          aria-label={copied ? "Copied product id" : "Copy product id"}
          className="max-lg:min-h-11"
          onClick={() => void navigator.clipboard?.writeText(product.id).then(() => setCopied(true))}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Another client’s Admin gives {product.name} a grant on their work by this id.
      </p>
    </Card>
  );
}

/**
 * Archive (AFK-980: its one home, out of the Overview's Lifecycle card and
 * the header's ⋯ menu). The exit, as a button. Archive takes the `destructive` variant — the app
 * contradicted itself here, colouring the same act two ways in two places,
 * and this settles it on the louder of the two. Restore stays plain,
 * following the app's own rule that the reversing direction is not coloured.
 *
 * Not a bordered danger zone: nothing on this page destroys anything.
 * Archiving keeps the record, the docs, the todos and the whole workspace,
 * and a zone whose only occupant is a reversible toggle teaches people to
 * ignore the border before anything genuinely dangerous arrives in it.
 */
function ArchiveCard({
  product,
  onArchive,
  archiving,
  failure,
}: {
  product: Product;
  onArchive: () => void;
  archiving: boolean;
  /** The last press's refusal, read under the button (AFK-11246). */
  failure: string | null;
}) {
  const archived = product.status === "archived";
  return (
    <Card
      id="archive"
      label="Archive"
      action={
        <Badge
          className={
            archived
              ? "border border-border bg-transparent text-muted-foreground"
              : "bg-primary-soft text-primary"
          }
        >
          {product.status}
        </Badge>
      }
    >
      <p className="text-xs text-muted-foreground">
        {archived
          ? "The record, the docs and the workspace are all still here. No run can start while it is archived, and the todos stay readable."
          : "Archiving keeps the record, the docs and the workspace, and stops runs being started. Restoring is the same button."}
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {archived ? (
          <Button variant="outline" size="sm" disabled={archiving} focusableWhenDisabled onClick={onArchive}>
            {archiving ? "Restoring…" : "Restore"}
          </Button>
        ) : (
          <Button
            size="sm"
            className="bg-destructive/20 text-destructive hover:bg-destructive/30"
            disabled={archiving}
            focusableWhenDisabled
            onClick={onArchive}
          >
            {archiving ? "Archiving…" : "Archive"}
          </Button>
        )}
      </div>
      <PressRefusal line={failure} />
    </Card>
  );
}
