"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { approverWords, type ClickOpPlatformsView, type PlatformRowView } from "@/lib/domain/click-op-platforms";
import { useDetail } from "@/lib/client-data";
import { momentDayWords } from "@/lib/moment-words";
import { Button } from "@/components/ui/button";
import Card from "./SettingsCard";
import Loading from "./Loading";
import RefText from "./RefText";
import { KIND_LABELS, KindHosts } from "./ClickOpHosts";

/**
 * The Click-op platforms card on a product's Settings (AFK-11817, rows C1
 * to C9 of AFK-11782's plan): where a click op may act for the product, its
 * own declarations as rows, its client's folded below them with the link up
 * to the client's Settings, and afk's own folded last. Read only: a session
 * proposes a platform and the Security lead judges it.
 */
export function ProductClickOpPlatformsCard({
  product,
  clientName,
  clientHref,
}: {
  product: { id: string; name: string };
  clientName: string;
  /** The client's Settings, at its own Click-op platforms card. */
  clientHref: string;
}) {
  const { data, failure } = useDetail<ClickOpPlatformsView>(`/api/click-ops/products/${encodeURIComponent(product.id)}/platforms`);
  return (
    <PlatformsCard
      data={data}
      failure={failure}
      lede={
        <>
          Where a click op may act for {product.name}: afk&rsquo;s own platforms, {clientName}&rsquo;s and {product.name}&rsquo;s. A
          session proposes a platform with the hosts its pages need and the page afk reads the signed-in account from, and
          the Security lead judges it against the Security standard. Nobody adds one here.
        </>
      }
      fold={data?.client && <FromClient name={data.client.name} href={clientHref} platforms={data.client.platforms} />}
    />
  );
}

/** The same card on a client's Settings (rows C1 to C9 for a client): the client's own declarations and afk's own. */
export function ClientClickOpPlatformsCard({ client }: { client: { id: string; name: string } }) {
  const { data, failure } = useDetail<ClickOpPlatformsView>(`/api/click-ops/clients/${encodeURIComponent(client.id)}/platforms`);
  return (
    <PlatformsCard
      data={data}
      failure={failure}
      lede={
        <>
          Where a click op may act for every product of {client.name}, beside afk&rsquo;s own platforms. A session on any of{" "}
          {client.name}&rsquo;s products proposes one, that product&rsquo;s Security lead judges it against its Security
          standard, and the other products&rsquo; Security leads are told. Nobody adds one here.
        </>
      }
    />
  );
}

/**
 * The card both draw: the lede, the line while click ops or declared
 * platforms are off (row C8), the rows declared at this level or None
 * declared, a product's fold of its client's, and afk's own. Its head
 * stands while the read is out (row C3, AFK-9051).
 */
function PlatformsCard({
  data,
  failure,
  lede,
  fold,
}: {
  data: ClickOpPlatformsView | null;
  failure: string | null;
  lede: ReactNode;
  fold?: ReactNode;
}) {
  if (!data) {
    return (
      <Card id="click-op-platforms" section="Click-op platforms" label="Click-op platforms">
        <Loading failure={failure} name="Click-op platforms" />
      </Card>
    );
  }
  return (
    <Card
      id="click-op-platforms"
      section="Click-op platforms"
      label={data.own.length ? `Click-op platforms · ${data.own.length}` : "Click-op platforms"}
    >
      <p className="text-xs text-muted-foreground">{lede}</p>
      {data.off && <p className="text-xs text-muted-foreground">{data.off}</p>}
      {data.own.length === 0 && <p className="text-sm text-muted-foreground">None declared.</p>}
      {data.own.map((p) => (
        <PlatformRow key={p.name} platform={p} />
      ))}
      {fold}
      <BuiltIns lines={data.builtIns} />
    </Card>
  );
}

/** Labels and hosts side by side at desk, and each label above its hosts on a phone (row C9). */
const DT = "text-muted-foreground";
const DD = "min-w-0 [overflow-wrap:anywhere] max-sm:mb-1";

/**
 * A declared platform (row C5), as the Tools card draws a tool: its name,
 * its why, its hosts by kind, the pages afk reads the account from and
 * signs out at, and who proposed and approved it.
 */
function PlatformRow({ platform: p }: { platform: PlatformRowView }) {
  const own = p.hosts.filter((h) => h.kind === "own");
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2.5">
      <span className="font-mono text-sm font-semibold wrap-anywhere">{p.name}</span>
      <p className="text-xs">{p.why}</p>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[max-content_1fr]">
        {own.length > 0 && (
          <>
            <dt className={DT}>Own sites</dt>
            <dd className={DD}>
              <KindHosts hosts={own} />
            </dd>
          </>
        )}
        {KIND_LABELS.map(([kind, label]) => {
          const these = p.hosts.filter((h) => h.kind === kind);
          if (!these.length) return null;
          return (
            <div key={kind} className="contents">
              <dt className={DT}>{label}</dt>
              <dd className={DD}>
                <KindHosts hosts={these} />
              </dd>
            </div>
          );
        })}
        <dt className={DT}>Account from</dt>
        <dd className={DD}>
          <span className="font-mono">{p.account}</span>
        </dd>
        <dt className={DT}>Signs out at</dt>
        <dd className={DD}>
          <span className="font-mono">{p.signOut}</span>
        </dd>
      </dl>
      <p className="text-2xs text-muted-foreground">
        {p.proposedBy === null ? (
          <>Approved by {approverWords(p.approvedBy, "’")} on </>
        ) : (
          <>
            Proposed by <RefText text={p.proposedBy} /> · approved by {approverWords(p.approvedBy, "’")} on{" "}
          </>
        )}
        {momentDayWords(p.approvedAt)}
      </p>
    </div>
  );
}

/**
 * A client's declarations on a product's card (row C7), as the client's
 * credentials fold there: *From ⟨client⟩ · n*, closed by default, with the
 * link up to the client's Settings (decision 9); with none, no fold.
 */
function FromClient({ name, href, platforms }: { name: string; href: string; platforms: PlatformRowView[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {platforms.length === 0 ? (
          <span className="text-xs font-medium text-muted-foreground">From {name} · 0</span>
        ) : (
          <Button variant="ghost" size="xs" aria-expanded={open} className="-ml-1.5 max-w-full min-w-0 pl-1.5 text-muted-foreground" onClick={() => setOpen((o) => !o)}>
            {open ? <ChevronDown /> : <ChevronRight />}
            <span className="truncate">From {name} · {platforms.length}</span>
          </Button>
        )}
        <Link href={href} className="-my-2 ml-auto inline-flex min-h-11 shrink-0 items-center text-xs font-medium text-primary hover:underline lg:my-0 lg:min-h-0">
          {name}&rsquo;s Settings
        </Link>
      </div>
      {open && platforms.map((p) => <PlatformRow key={p.name} platform={p} />)}
    </div>
  );
}

/** afk's own platforms (row C6), folded as *Also reached* folds afk's base list: closed by default, a line each. */
function BuiltIns({ lines }: { lines: string[] }) {
  return (
    <details className="mt-1 border-t border-border pt-2.5 text-xs">
      <summary className="min-h-11 cursor-pointer lg:min-h-0">
        afk&rsquo;s own · {lines.length} platforms
      </summary>
      {lines.map((l) => (
        <p key={l} className="mt-1.5 text-2xs break-words text-muted-foreground">
          {l}
        </p>
      ))}
    </details>
  );
}
