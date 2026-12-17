"use client";

import { releaseRefWords } from "@/lib/contract-words";
import { ArchitectureChange, TextFold } from "./ArchitectureViews";
import { AmendmentAnswers } from "./AmendmentAnswer";
import { FirstDraftBody, RewriteBody, RewriteSettled } from "./FirstDraftBody";
import { AgreementTerms } from "./AgreementCard";
import { TextDiff } from "./TextDiff";
import { Fragment } from "react";
import Link from "next/link";
import { Check, Minus, TriangleAlert } from "lucide-react";
import { type AmendmentDecisionView, type AmendmentDetail, type LeanInboxItem } from "@/lib/domain/activity";
import { AmendmentTool } from "./AmendmentTool";
import { SIGNED_ROLE_DOCS, WORKING_AGREEMENT_TITLE } from "@/lib/domain/sessions";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { RELATIONSHIP_KIND_LABEL, type ConsultationAsk } from "@/lib/domain/relationships";
import { useDetail } from "@/lib/client-data";
import Loading from "./Loading";
import Markdown from "./Markdown";
import RefChip from "./RefChip";
import RefText from "./RefText";

/**
 * A pending Ops policy amendment: the edit word for word, its why, and
 * *Accept*, *Decline…* and *Change it…*, settled as the stage settles one.
 * The item carries only which amendment it is (AFK-2116), so the pane reads
 * the rest as it opens, and draws nothing of another one's while it does.
 */
export function AmendmentBody({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  return <AmendmentRead product={item.product!} amendmentId={item.amendment!.id} onActed={onActed} />;
}

/**
 * An amendment read by its id and drawn as its Inbox pane draws it (AFK-3452):
 * the pane's own body, and a trust todo's page, so the two can't disagree.
 * The page leaves out the why, which is its body, and draws a settled one
 * with how it settled in place of the three buttons.
 */
export function AmendmentRead({
  product,
  amendmentId,
  onActed,
  why = true,
  settled,
  onPage = false,
}: {
  product: { id: string; name: string };
  amendmentId: string;
  onActed: () => void;
  why?: boolean;
  /** How it settled, where it no longer waits for an answer: no Accept is drawn. */
  settled?: string;
  /** Drawn on its trust todo's page (AFK-13045), which names the rest of its set first. */
  onPage?: boolean;
}) {
  const { data, failure } = useDetail<AmendmentDetail>(
    `/api/products/${encodeURIComponent(product.id)}/amendments/${encodeURIComponent(amendmentId)}`,
  );
  if (data?.id !== amendmentId) return <Loading failure={failure} name="This amendment" className="border-t border-border pt-3 text-sm text-muted-foreground" />;
  return (
    <>
      {/* A trust todo's page names the rest of its set (AFK-13045), true whether it waits or not. */}
      {onPage && <TogetherWith a={data} />}
      {/* The decision leads the body (AFK-13045); a settled one is drawn only where it named one. */}
      <DecisionLead decision={data.decision} settled={settled !== undefined} />
      {data.members ? (
        <AmendmentSetLoaded item={{ product }} a={data} onActed={onActed} why={why} settled={settled} />
      ) : (
        <AmendmentLoaded item={{ product }} a={data} onActed={onActed} why={why} settled={settled} />
      )}
    </>
  );
}

/**
 * The earlier decision an amendment carries (AFK-13045), under The
 * decision: the plan by its title, or a person's answer, each a link ending
 * in an arrow; or, where none is named, that Accept is the decision.
 */
function DecisionLead({ decision, settled }: { decision: AmendmentDecisionView | null | undefined; settled: boolean }) {
  // Not read, or a settled one that named none: nothing to lead with.
  if (decision === undefined) return null;
  if (settled && !decision) return null;
  const href = decision && "href" in decision ? decision.href : null;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The decision</h3>
      {href ? (
        <Link href={href} className="text-sm text-primary underline-offset-2 hover:underline">
          {decisionWords(decision)} →
        </Link>
      ) : (
        <p className="text-sm">{decisionWords(decision)}</p>
      )}
    </div>
  );
}

/**
 * The decision in words (AFK-13045): the plan by its title, a person's
 * answer by their first name and the question's header, one at a scope the
 * reader can't see by where it sits alone, or, where none is named, that
 * Accept is the decision.
 */
function decisionWords(decision: AmendmentDecisionView | null): string {
  if (decision === null) return "No plan or answer decided this before, so Accept is the decision.";
  const what = decision.kind === "plan" ? "A plan" : "An answer";
  if ("hidden" in decision) return `${what} ${decision.hidden === "client" ? "at the client" : "on another product"}`;
  return decision.kind === "plan" ? decision.title : `${decision.by}'s answer to ${decision.header}`;
}

/** "Together with AFK-12 and AFK-14" (AFK-13045): the rest of an amendment's set, by ref, on its trust todo's page; nothing where it has none. */
function TogetherWith({ a }: { a: AmendmentDetail }) {
  const others = (a.members ?? []).filter((m) => m.id !== a.id && m.trust);
  if (others.length === 0) return null;
  return (
    <p className="text-sm">
      Together with{" "}
      {others.map((m, i) => (
        <Fragment key={m.id}>
          {i > 0 && (i === others.length - 1 ? " and " : ", ")}
          <RefChip refId={m.trust!.ref} />
        </Fragment>
      ))}
    </p>
  );
}

/** What an amendment's Accept writes, by its document, as the pane's line under The change says it. */
interface AcceptContext {
  productName: string | undefined;
  objecting: string;
  objectingCount: number;
}

/** ", everywhere it appears" on an edit that replaces every occurrence. */
const everywhere = (a: AmendmentDetail) => (a.replaceAll ? ", everywhere it appears" : "");

const ACCEPT_WORDS: Record<AmendmentDetail["document"], (a: AmendmentDetail, c: AcceptContext) => string> = {
  security_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Security standard, and the Security lead judges by it from then on.`,
  tech_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Quality register, signed by you, and every Verify reads it from then on.`,
  delivery_lead: (a) => `Accept writes it word for word${everywhere(a)} into the Balance standard, signed by you, and the delivery lead orders upkeep by it from then on.`,
  architect: (a, c) =>
    `Accept writes it into ${c.productName ?? "the product"}'s Architecture${(a.relationships?.length ?? 0) > 0 ? " and records the relationships below" : ""}, signed by you, and the weekly check reads it from then on.${c.objecting ? ` It overrules ${c.objecting}, who ${c.objectingCount === 1 ? "objects" : "object"}.` : ""}`,
  ops_manager: (a) => `Accept writes it word for word${everywhere(a)} into the Ops policy, signed by you, and sessions may act on it from then on.`,
};

/**
 * Amendments answered together (AFK-13045): each member under its
 * document's name, its ref and its own trust title, drawn as its own pane
 * would draw it but for the answers, then the set's line and one set of
 * answers, held to these members.
 */
function AmendmentSetLoaded({
  item,
  a,
  onActed,
  why,
  settled,
}: {
  item: Pick<LeanInboxItem, "product">;
  a: AmendmentDetail;
  onActed: () => void;
  why: boolean;
  settled?: string;
}) {
  const members = a.members!;
  const n = members.length;
  return (
    <>
      {members.map((m) => (
        <section key={m.id} aria-label={`${documentTitle(m)}, ${m.trust?.ref ?? "a change"}`} className="flex flex-col gap-3 border-t border-border pt-3">
          <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            <span>{documentTitle(m)}</span>
            {m.trust && <RefChip refId={m.trust.ref} />}
            {m.trust && <span className="font-normal text-muted-foreground">{m.trust.title}</span>}
          </h3>
          {m.rewrite && settled === undefined ? (
            <RewriteBody item={item} a={m} onActed={onActed} why={why || m.id !== a.id} answers={false} />
          ) : (
            <AmendmentLoaded item={item} a={m} onActed={onActed} why={why || m.id !== a.id} settled={settled} answers={false} />
          )}
        </section>
      ))}
      {settled !== undefined ? (
        <p className="text-xs text-muted-foreground">{settled}. It no longer waits for an answer.</p>
      ) : (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <p className="text-xs leading-normal text-muted-foreground">
            {n === 2
              ? "Accept writes both changes, or neither if a document has moved since they were drafted. Decline and Change it… answer both."
              : `Accept writes all ${n} changes, or none if a document has moved since they were drafted. Decline and Change it… answer all ${n}.`}
          </p>
          <AmendmentAnswers
            productId={item.product!.id}
            productName={item.product?.name}
            amendmentId={a.id}
            document={a.document}
            set={members.map((m) => m.id)}
            onActed={onActed}
          />
        </div>
      )}
    </>
  );
}

/** A member's document by name: its Working agreement on an unmanaged product (AFK-2654). */
function documentTitle(a: AmendmentDetail): string {
  return a.agreement ? WORKING_AGREEMENT_TITLE : (SIGNED_ROLE_DOCS[a.document] ?? "Document");
}

/**
 * An Architecture change's relationships in words (AFK-2428): each one it
 * records, changes or removes, what crosses and where it is defined, and
 * who is consulted on it. Where the provider has no architect, the
 * consumer's records it, and the line says so.
 */
function RelationshipWrites({ rows }: { rows: NonNullable<AmendmentDetail["relationships"]> }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Relationships</h3>
      <ul className="flex flex-col gap-2 text-sm" aria-label="The relationships it records">
        {rows.map(({ write: w, provider, consumer, current, providerHasArchitect }) => {
          const verb = w.action === "remove" ? "Removes" : current ? "Changes" : "Records";
          const crosses = w.action === "remove" ? (current?.crosses ?? "") : w.crosses;
          return (
            <li key={`${w.providerId}/${w.consumerId}/${w.kind}`} className="flex flex-col gap-0.5">
              <span>
                <span className="font-medium">{verb}</span> what {provider} gives {consumer} · <span className="text-info">{RELATIONSHIP_KIND_LABEL[w.kind]}</span>
              </span>
              {crosses && <span className={w.action === "remove" ? "text-muted-foreground line-through" : undefined}>{crosses}</span>}
              {w.action === "set" && current && current.crosses !== w.crosses && <span className="text-xs text-muted-foreground">Was: {current.crosses}</span>}
              {w.action === "set" && (w.contract || w.evidence.length > 0) && (
                <span className="text-xs text-muted-foreground">
                  {w.contract && <>Defined in <code className="font-mono">{w.contract}</code>. </>}
                  {w.evidence.length > 0 && <>Touched by <code className="font-mono">{w.evidence.join(", ")}</code>.</>}
                </span>
              )}
              {w.action === "set" && w.release !== undefined && (
                <span className="text-xs text-muted-foreground">
                  {w.release ? <>A release is {releaseRefWords(w.release, w.contract)}. {consumer} is on {w.pin ?? current?.pin?.release ?? "no release yet"}.</> : <>No release is watched.</>}
                </span>
              )}
              {w.action === "set" && <span className="text-xs text-muted-foreground">Consulted on it: {w.roles.map((r) => ROLE_LABEL[r]).join(", ")}.</span>}
              {!providerHasArchitect && <span className="text-xs text-warning">{provider} has no architect, so {consumer}'s architect records it.</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Who objects to a change, by product and role, in one phrase. */
function objectors(asks: readonly ConsultationAsk[]): string {
  const names = asks.filter((a) => a.verdict === "object").map((a) => `${a.productName}'s ${ROLE_LABEL[a.role]}`);
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Who was asked about a change's relationships before it reached you
 * (AFK-2429), role by role, as boards 3 and 5 draw it: an objection first,
 * then each that agrees, then each nobody could ask, and why.
 */
function WhoWasAsked({ asks }: { asks: readonly ConsultationAsk[] }) {
  const order = (a: ConsultationAsk) => (a.verdict === "object" ? 0 : a.state === "asked" ? 1 : 2);
  const rows = [...asks].sort((x, y) => order(x) - order(y));
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Who was asked</h3>
      <ul className="flex flex-col text-sm" aria-label="Who was asked">
        {rows.map((a) => {
          const Icon = a.verdict === "object" ? TriangleAlert : a.verdict === "agree" ? Check : Minus;
          const said =
            a.state === "off"
              ? `Not asked: ${a.productName} has no ${ROLE_LABEL[a.role].toLowerCase()} switched on.`
              : a.state === "unreachable"
                ? "Not asked: it could not be reached."
                : a.verdict === "object"
                  ? `Objects. ${a.words ?? ""}`
                  : `Agrees. ${a.words ?? ""}`;
          return (
            <li key={`${a.productId}/${a.role}`} className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2 gap-y-0.5 border-b border-border py-2 last:border-b-0 md:grid-cols-[20px_minmax(0,14rem)_minmax(0,1fr)]">
              <Icon
                aria-hidden
                className={`mt-0.5 size-4 ${a.verdict === "object" ? "text-warning" : a.verdict === "agree" ? "text-success" : "text-muted-foreground"}`}
              />
              <span className={a.state === "asked" ? "font-medium" : "text-muted-foreground"}>
                {a.productName} {ROLE_LABEL[a.role].toLowerCase()}
              </span>
              <span className={`col-start-2 md:col-start-3 ${a.verdict === "object" ? "text-warning" : a.state === "asked" ? "" : "text-muted-foreground"}`}>{said}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AmendmentLoaded({
  item,
  a,
  onActed,
  why = true,
  settled,
  answers = true,
}: {
  item: Pick<LeanInboxItem, "product">;
  a: AmendmentDetail;
  onActed: () => void;
  why?: boolean;
  settled?: string;
  /** Its own answers and settled line, left to its set where it is answered with others (AFK-13045). */
  answers?: boolean;
}) {
  // A first draft is its own pane (AFK-3547): the whole text, or an Architecture's views small.
  if (a.creates && settled === undefined) return <FirstDraftBody item={item} a={a} onActed={onActed} />;
  // A rewrite reads its new text whole (AFK-6983), never the whole old text in red.
  if (a.rewrite) return settled === undefined ? <RewriteBody item={item} a={a} onActed={onActed} why={why} /> : <RewriteSettled a={a} settled={settled} />;
  const objecting = objectors(a.consulted ?? []);
  const objectingCount = (a.consulted ?? []).filter((c) => c.verdict === "object").length;

  return (
    <>
      {objecting && (
        <p role="note" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            {objecting} {objectingCount === 1 ? "objects" : "object"} to this change. Who was asked says why; Accept overrules {objectingCount === 1 ? "it" : "them"}.
          </span>
        </p>
      )}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The change</h3>
        {a.agreementCard ? (
          // A Working agreement's change, its terms before and after (AFK-2654, board 2).
          <AgreementTerms card={a.agreementCard} fold={<TextDiff oldString={a.oldString} newString={a.newString} />} />
        ) : a.document === "architect" && a.views ? (
          <>
            <ArchitectureChange before={a.views.before} after={a.views.after} productName={item.product?.name} />
            <TextFold>
              <TextDiff oldString={a.oldString} newString={a.newString} />
            </TextFold>
          </>
        ) : a.document === "architect" && a.stale ? (
          // A change another Accept left stale says so in words (AFK-10265), as the proposal pane does, never as a bare diff.
          <>
            <p role="note" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                It can't be drawn: the Architecture has changed since the architect drew it, so it no longer applies. Change it… sends it back to be redrawn.
              </span>
            </p>
            <TextFold>
              <TextDiff oldString={a.oldString} newString={a.newString} />
            </TextFold>
          </>
        ) : a.document === "architect" ? (
          // A settled one whose views no longer draw keeps its text folded, never a bare diff (AFK-10265).
          <TextFold>
            <TextDiff oldString={a.oldString} newString={a.newString} />
          </TextFold>
        ) : (
          <TextDiff oldString={a.oldString} newString={a.newString} />
        )}
        {settled === undefined && !(a.document === "architect" && a.stale) && <p className="text-xs leading-normal text-muted-foreground">
          {a.agreementCard ? a.agreementCard.accept : ACCEPT_WORDS[a.document](a, { productName: item.product?.name, objecting, objectingCount })}
        </p>}
      </div>
      {(a.relationships?.length ?? 0) > 0 && <RelationshipWrites rows={a.relationships!} />}
      <AmendmentTool tool={a.tool} settled={settled !== undefined} />
      {(a.consulted?.length ?? 0) > 0 && <WhoWasAsked asks={a.consulted!} />}
      {(a.held?.length ?? 0) > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Waiting on it</h3>
          <ul className="flex flex-col gap-1 text-sm" aria-label="Held changes waiting on it">
            {a.held.map((h) => (
              <li key={h.ref + h.change}>
                <RefText text={`${h.ref}: ${h.change}`} />
              </li>
            ))}
          </ul>
          <p className="text-xs leading-normal text-muted-foreground">
            {a.held.length === 1 ? "This change needs" : "These changes need"} what the amendment would let the standard accept. Accept, and the Security lead
            judges {a.held.length === 1 ? "it" : "them"} again under it; Decline, and {a.held.length === 1 ? "it is" : "they are"} declined.
          </p>
        </div>
      )}
      {why && a.why.trim() && (
        <div className="text-sm">
          <Markdown>{a.why}</Markdown>
        </div>
      )}
      {!answers ? null : settled !== undefined ? (
        <p className="text-xs text-muted-foreground">{settled}. It no longer waits for an answer.</p>
      ) : (
        <AmendmentAnswers
          productId={item.product!.id}
          productName={item.product?.name}
          amendmentId={a.id}
          document={a.document}
          noAccept={a.document === "architect" && !!a.stale}
          onActed={onActed}
        />
      )}
    </>
  );
}
