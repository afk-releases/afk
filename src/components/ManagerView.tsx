"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ROLE_LABEL, type RoleJob } from "@/lib/domain/jobs";
import { type MoneyWaitPayload, type RoleSessionsPayload } from "@/lib/domain/role-pages";
import { type ProductDetail, productDetailUrl } from "@/lib/domain/route-contracts";
import { PASS_LABEL, type PassKind } from "@/lib/domain/sessions";
import { PASS_TASK } from "@/lib/wakes";
import { type WatchedPlaces } from "@/lib/watched-places";
import { useDetail, useDoc } from "@/lib/client-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import MissingOrLoading from "./MissingOrLoading";
import PageHeader from "./PageHeader";
import RoleTab, { ROLE_INTRO } from "./RoleTab";
import { ScreenHost } from "./Screens";
import { useSessionUrlState } from "./SessionPane";
import { useStatusRefresh } from "./StatusProvider";
import { Card } from "./OverviewCard";
import { ArchPassCard, PassScheduleCard, UxPassCard } from "./PassCards";
import VulnerabilitiesCard from "./VulnerabilitiesCard";
import { DeliveryLeadDayCard, DeliveryLeadNotice } from "./DeliveryLeadCards";
import { ArchitectBeforeBaseline, ArchitectNotice, ArchitectPageDrawing, ArchitectWaiting, RelationshipsCard, WhileFirstDrawingWaits } from "./ArchitectCards";
import { PAGE_SCROLL } from "./C4Frame";
import TranscriptReviewCard from "./TranscriptReviewCard";
import GuardrailCard from "./GuardrailCard";
import WatchedPlacesCard from "./WatchedPlacesCard";
import TabTitle, { TAB_RANK } from "./TabTitle";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { refTitle } from "@/lib/tab-title";

/** What a role does once it is on, as its off page lists it; `p` is the product's name. */
const ROLE_DOES: Record<RoleJob, (p: string) => string[]> = {
  product_manager: (p) => [
    `proposes ${p}'s work from the goals, and keeps the roadmap`,
    "places the epics in the Plan from the milestones",
    "holds a kick-off with you when it's switched on, then reaches you in the Inbox",
  ],
  ux_manager: (p) => [
    `answers the UX questions ${p}'s sessions ask, before they reach you`,
    `keeps ${p}'s UX standard`,
    "runs a UX pass on a schedule",
  ],
  tech_lead: (p) => [
    `answers the verification questions ${p}'s sessions ask, and how the code is organised, before they reach you`,
    `keeps ${p}'s Verification standard, and the Quality register, which changes only when you accept it`,
    "runs a codebase pass on a schedule",
  ],
  ops_manager: (p) => [
    `answers the ops questions ${p}'s sessions ask — a command, an environment, timing — before they reach you`,
    `works from ${p}'s Ops policy, which changes only when you accept a recommendation`,
    "sources what sessions need from outside, and asks you only where a wall blocks the way",
    `runs an operations pass on a schedule once ${p} serves people, checking each place it serves from is watched`,
  ],
  security_lead: (p) => [
    `answers the security questions ${p}'s sessions ask — secrets, data, dependencies, auth — before they reach you`,
    `keeps ${p}'s Security standard, which changes only when you accept it`,
    "runs a security pass on a schedule, and watches every day for new vulnerabilities in what it depends on",
    `reviews ${p}'s transcripts every day — every exploration, and a sample of the rest — for credentials misused, data leaving and injected instructions`,
  ],
  delivery_lead: (p) => [
    `orders ${p}'s upkeep, the work nobody owns, against the balance standard, which changes only when you accept it`,
    "checks each incident is still live, and says why it goes first",
    "asks whoever filed a todo whether it still applies once it has sat for two weeks, or something that landed touches it, at most once a day each",
    "asks a filer to set a wait where a todo's condition is only written down",
  ],
  architect: (p) => [
    `keeps three views of ${p}: who uses it and what it talks to, what it runs and stores, and where each part runs. You sign each change`,
    "draws the change in shape beside a proposal, before the work is broken into todos",
    `answers the architecture questions ${p}'s sessions ask, before they reach you`,
    "checks each week that the views still match the repos, and asks you about what has drifted",
    `records what ${p} gives other products, and asks their roles before changing it`,
  ],
};

/** Which pass a role owns: its card moved here from Overview (AFK-832). */
const ROLE_PASS: Partial<Record<RoleJob, PassKind>> = { tech_lead: "architecture", ux_manager: "ux", security_lead: "security", ops_manager: "operations" };

/** "codebase pass", "UX pass", "security pass": a pass named mid-sentence. */
function passInSentence(kind: PassKind): string {
  const label = PASS_LABEL[kind];
  return label.startsWith("UX") ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

/** "The UX manager", "the tech lead": a role named mid-sentence. */
function roleInSentence(role: RoleJob): string {
  const label = ROLE_LABEL[role];
  return label.startsWith("UX") ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * One manager's own page at its product's scope (AFK-832):
 * `/p/<product>/product-manager`, `ux-manager`, `tech-lead` or `ops-manager`.
 * The sidebar shows all five at product scope, on or off, and this page is
 * where a role is switched either way — the Roles card on Overview it
 * replaced is gone.
 *
 * **On**, it is the role's place (`RoleTab`): Sessions, a session open in
 * place under `?session=`, the product manager's stage, and the role's own
 * cards, with the pass schedule after Sessions on Tech lead and UX manager.
 * An On chip and *Switch off* sit in the header. Switching off asks nothing:
 * it removes only the role's row, and *Switch on* undoes it.
 *
 * **Off**, it says what the role does and offers *Switch on*, and on Tech
 * lead and UX manager the pass can still be run once by hand (AFK-393). A
 * link to one of its sessions still opens it in place, so an old link never
 * dead-ends because the role was switched off since.
 */
export default function ManagerView({ productId, role }: { productId: string; role: RoleJob }) {
  const pid = encodeURIComponent(productId);
  const { data: detail, missing, failure, refresh } = useDetail<ProductDetail>(productDetailUrl(productId));
  const { data: roleSessions, failure: roleSessionsFailure, refresh: refreshRoleSessions } = useDetail<RoleSessionsPayload>(
    `/api/products/${pid}/managers/sessions`,
  );
  const [openSession, setOpenSession] = useSessionUrlState();
  const { doc, selectedDocId, setSelectedDocId } = useDoc();
  const refreshStatus = useStatusRefresh();
  const { switching, switchSaid, switchFailure, switchRole } = useSwitchRole(productId, role, () => {
    // The sidebar marks an off manager from the chrome's read; the page holds its word for its own two.
    refreshStatus();
    return Promise.all([refresh(), refreshRoleSessions()]);
  });
  const { passBusy, passFailure, runFailure, runRoleless, runNow } = usePassStart(productId);

  if (missing || !detail) {
    return (
      <MissingOrLoading
        missing={missing}
        failure={failure}
        noun="product"
        title={ROLE_LABEL[role]}
        name={`The ${roleInSentence(role)}'s page`}
      />
    );
  }
  const { product, commitsSinceArchPass } = detail;
  const on = product.rolesOn.includes(role);
  const pass = ROLE_PASS[role] ?? null;

  const schedule = on && pass && (
    <HeldPassScheduleCard
      product={product}
      pass={pass}
      commitsSinceArchPass={commitsSinceArchPass}
      onChanged={refresh}
      onRunPass={runNow}
      runPassBusy={passBusy ? pass : null}
      runFailure={runFailure}
    />
  );

  const architect = on && role === "architect";
  // The Architect page draws its views first, at the page's width (AFK-14987).
  const lead = architect ? (
    <ArchitectPageDrawing
      productId={product.id}
      productSlug={product.slug}
      productName={product.name}
      intro={ROLE_INTRO.architect}
      onOpenDoc={(id) => setSelectedDocId(id, "push")}
    />
  ) : undefined;
  const roleTab = () => (

      <RoleTab
        product={product}
        role={role}
        sessions={roleSessions?.roles.find((r) => r.role === role) ?? null}
        sessionsFailure={roleSessionsFailure}
        sessionId={openSession}
        onOpenSession={(id) => setOpenSession(id, "push")}
        onSwitchSession={(id) => setOpenSession(id)}
        onChanged={refresh}
        onSessionsChanged={refreshRoleSessions}
        doc={selectedDocId ? doc : null}
        onSelectDoc={setSelectedDocId}
        beforeSessions={
          role === "delivery_lead" && on ? (
            <DeliveryLeadNotice productId={product.id} productSlug={product.slug} />
          ) : role === "architect" && on ? (
            <>
              <ArchitectNotice productId={product.id} productSlug={product.slug} productName={product.name} />
              <RelationshipsCard productId={product.id} productName={product.name} />
            </>
          ) : undefined
        }
        afterSessions={
          role === "delivery_lead" && on ? (
            <DeliveryLeadDayCard productId={product.id} productSlug={product.slug} />
          ) : role === "architect" && on ? (
            <ArchitectBeforeBaseline productId={product.id} productName={product.name} does={ROLE_DOES.architect(product.name)} />
          ) : role === "security_lead" && on ? (
            <>
              {schedule}
              <GuardrailCard productId={product.id} />
              <VulnerabilitiesCard productId={product.id} />
              <TranscriptReviewCard productId={product.id} />
            </>
          ) : role === "ops_manager" && on ? (
            <>
              {schedule}
              <WatchedPlacesCard productId={product.id} productName={product.name} />
            </>
          ) : (
            schedule
          )
        }
        lead={lead}
      />
  );

  const body =
    on || openSession ? (
      roleTab()
    ) : (
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-5 lg:px-6">
        <Card label={`${ROLE_LABEL[role]} is off`}>
          <p className="text-sm">
            The {roleInSentence(role)} isn&apos;t on for {product.name}. When it&apos;s on, it:
          </p>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
            {ROLE_DOES[role](product.name).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {switchRole && (
            <div className="mt-1">
              <Button size="sm" onClick={() => switchRole(true)} disabled={switching}>
                {switching ? "Switching on…" : `Switch on the ${roleInSentence(role)}`}
              </Button>
            </div>
          )}
          {switchSaid && (
            <p role="status" className="text-sm text-muted-foreground">
              {switchSaid}
            </p>
          )}
          <PressRefusal line={switchFailure} />
        </Card>
        {pass === "architecture" && (
          <ArchPassCard
            commitsSinceArchPass={commitsSinceArchPass}
            everRun={product.repos.some((r) => r.lastArchPassCommit)}
            onArchPass={() => runRoleless("architecture")}
            archPassBusy={passBusy}
          />
        )}
        {/* The hold is the product's whether the role is on or not (AFK-1004). */}
        {role === "security_lead" && <GuardrailCard productId={product.id} />}
        {pass === "ux" && (
          <UxPassCard lastUxPassAt={product.lastUxPassAt} onUxPass={() => runRoleless("ux")} uxPassBusy={passBusy} />
        )}
        <PressRefusal line={passFailure} />
      </div>
    );

  const shown = openSession
    ? roleSessions?.roles.find((r) => r.role === role)?.sessions.find((s) => s.id === openSession)
    : undefined;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* The open session leads the tab as its own page reads, and a doc over it (AFK-867). */}
      {shown && <TabTitle selected={refTitle(shown.ref, shown.title)} />}
      {doc && doc.id === selectedDocId && <TabTitle selected={doc.title} rank={TAB_RANK.doc} />}
      <PageHeader
        title={ROLE_LABEL[role]}
        meta={
          <Badge
            className={`text-2xs ${
              on ? "bg-primary-soft text-primary" : "border border-border bg-transparent text-muted-foreground"
            }`}
          >
            {on ? "On" : "Off"}
          </Badge>
        }
        controls={on && <OnControls product={product} role={role} switching={switching} onSwitchOff={switchRole && (() => switchRole(false))} />}
      />
      {/* Switch off's refusal, under the header rather than in its controls, where a sentence can't wrap (AFK-11246); the off card says Switch on's. */}
      <PressRefusal line={on ? switchFailure : null} className="shrink-0 px-4 pt-2 lg:px-6" />
      {/* A session's screen takes the page's place while it is open (AFK-613). */}
      <ScreenHost>
        <PageScroll product={product} drawing={architect && !openSession} session={!!openSession}>
          {body}
        </PageScroll>
      </ScreenHost>
    </div>
  );
}

/**
 * The header's controls while a role is on: on the Architect page what the
 * architect has waiting for you, left of Switch off (AFK-14987), which a
 * strip above the views says below `lg`; and Switch off, where the gate lets
 * the reader switch it.
 */
function OnControls({ product, role, switching, onSwitchOff }: { product: { id: string; slug: string }; role: RoleJob; switching: boolean; onSwitchOff: (() => void) | null }) {
  return (
    <>
      {role === "architect" && <ArchitectWaiting productId={product.id} productSlug={product.slug} />}
      {onSwitchOff && (
        <Button variant="ghost" size="sm" onClick={onSwitchOff} disabled={switching}>
          {switching ? "Switching off…" : "Switch off"}
        </Button>
      )}
    </>
  );
}

/**
 * The box the page scrolls in. A session open in place scrolls itself. On
 * the Architect page the drawing runs to the foot of this box, and a waiting
 * first drawing's answer bar sits beneath it (AFK-3549, AFK-14987).
 */
function PageScroll({ product, drawing, session, children }: { product: { id: string; name: string }; drawing: boolean; session: boolean; children: React.ReactNode }) {
  if (session) return <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>;
  const box = (
    <div {...{ [PAGE_SCROLL]: "" }} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      {children}
    </div>
  );
  if (!drawing) return <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">{children}</div>;
  return (
    <WhileFirstDrawingWaits productId={product.id} productName={product.name}>
      {(foot) => (
        <>
          {box}
          {foot}
        </>
      )}
    </WhileFirstDrawingWaits>
  );
}

/**
 * Switch a role on or off (AFK-832): Switching… stands until afk answers and
 * the page's reads after it land; a refusal reads under the header (Switch
 * off) or in the off card (Switch on), until it is pressed again (AFK-11246). Null where
 * the gate refuses the switch: it is an Admin's of the product, and a
 * Member reads it (AFK-2034).
 */
function useSwitchRole(productId: string, role: RoleJob, reread: () => Promise<unknown>) {
  const [switching, setSwitching] = useState(false);
  // What a switch on an unmanaged product left waiting on the Working agreement (AFK-2654).
  const [switchSaid, setSwitchSaid] = useState<string | null>(null);
  const { failure: switchFailure, saying } = usePressFailure();
  const switchRoles = useWrite("PATCH", `/api/products/${encodeURIComponent(productId)}/roles`, productId);

  async function switchRole(next: boolean) {
    if (!switchRoles) return;
    setSwitching(true);
    setSwitchSaid(null);
    const res = await saying(
      `Could not switch the ${roleInSentence(role)} ${next ? "on" : "off"}`,
      switchRoles<{ amendment?: { ref: string; team?: string } }>({ body: { role, on: next } }),
    );
    const amendment = res.ok ? res.data.amendment : undefined;
    if (amendment) {
      // The team the agreement is for, where the product names one (AFK-14305).
      const agreement = amendment.team ? `the Working agreement for ${amendment.team}` : "the Working agreement";
      setSwitchSaid(
        next
          ? `${agreement.charAt(0).toUpperCase()}${agreement.slice(1)} doesn't name the ${roleInSentence(role)}, so it comes on once ${amendment.ref}, the amendment naming it, is accepted in the Inbox.`
          : `Switched off. ${amendment.ref} in the Inbox takes the ${roleInSentence(role)} out of ${agreement} too.`,
      );
    }
    await reread();
    setSwitching(false);
  }
  return { switching, switchSaid, switchFailure, switchRole: switchRoles && switchRole };
}

/**
 * A pass started by hand, then its session (AFK-11246): a refusal reads
 * under the card pressed, until that press is made again; the role-less
 * pass's and Run now's apart, so one never reads under the other. Run now is
 * null where the gate refuses it.
 */
function usePassStart(productId: string) {
  const router = useRouter();
  // The role-less pass, or Run now, between the press and the session existing.
  const [passBusy, setPassBusy] = useState(false);
  const { failure: passFailure, saying } = usePressFailure();
  const { failure: runFailure, saying: sayingRun } = usePressFailure();
  const startExploration = useWrite("POST", "/api/explorations", productId);
  const runSchedule = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/pass-schedule`, productId);

  // A pass started by hand while its role is off (AFK-393): one press, one
  // conversation, read where every exploration is.
  async function runRoleless(kind: PassKind) {
    if (passBusy || !startExploration) return;
    setPassBusy(true);
    const res = await saying(
      `Could not start the ${passInSentence(kind)}`,
      startExploration<{ id: string }>({ body: { altitude: "product", attachId: productId, prompt: PASS_TASK[kind], job: kind } }),
    );
    setPassBusy(false);
    if (res.ok) router.push(`/sessions/${encodeURIComponent(res.data.id)}`);
  }

  // Run now (AFK-341): the pass schedule sweep's own wake, by hand.
  async function runNow(kind: PassKind) {
    if (passBusy || !runSchedule) return;
    setPassBusy(true);
    const res = await sayingRun(`Could not start the ${passInSentence(kind)}`, runSchedule<{ sessionId: string }>({ body: { pass: kind } }));
    setPassBusy(false);
    if (res.ok) router.push(`/sessions/${encodeURIComponent(res.data.sessionId)}`);
  }
  return { passBusy, passFailure, runFailure, runRoleless, runNow: runSchedule && runNow };
}

/** The pass's schedule card, saying so while its due pass waits for money (AFK-1948). */
function HeldPassScheduleCard({
  runFailure,
  ...props
}: Omit<Parameters<typeof PassScheduleCard>[0], "moneyWait" | "moneyWaitRead" | "notDue" | "notDueRead"> & {
  /** Run now's refusal, under the card until it is pressed again (AFK-11246). */
  runFailure: string | null;
}) {
  const { data, failure } = useDetail<MoneyWaitPayload>(`/api/products/${encodeURIComponent(props.product.id)}/money-wait`);
  // Until the read answers the card waits in the line's place, never "no wait" (AFK-8506).
  const moneyWaitRead = data === null ? { failure } : null;
  const moneyWait = data?.passes?.[props.pass] ?? null;
  return (
    <>
      {props.pass === "operations" ? (
        <OperationsPassScheduleCard {...props} moneyWait={moneyWait} moneyWaitRead={moneyWaitRead} />
      ) : (
        <PassScheduleCard {...props} moneyWait={moneyWait} moneyWaitRead={moneyWaitRead} />
      )}
      <PressRefusal line={runFailure} />
    </>
  );
}

/**
 * The operations pass's card (AFK-2878): due only while the accepted Ops
 * policy names a place the product serves people from, read from the route
 * the *What watches each place* card beside it reads, so the page fetches it
 * once. Until then it says so, and Run now still runs it.
 */
function OperationsPassScheduleCard(props: Omit<Parameters<typeof PassScheduleCard>[0], "notDue" | "notDueRead">) {
  const { data, failure } = useDetail<WatchedPlaces>(`/api/products/${encodeURIComponent(props.product.id)}/watched`);
  // Until /watched answers the card waits in the line's place, never "due" (AFK-8506).
  const notDueRead = data === null ? { failure } : null;
  const notDue = data && data.places.length === 0 ? "Not due until the Ops policy names a place that serves people" : null;
  return <PassScheduleCard {...props} notDue={notDue} notDueRead={notDueRead} />;
}
