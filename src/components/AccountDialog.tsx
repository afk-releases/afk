"use client";

import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { type AccountProvider, type AccountWithClients, BEDROCK_RESIDENCIES, type BedrockResidency, accountCredentialNoun, credentialNoun, KIRO_CREDIT_PRICE, type ModelMove, type ModelPin, OFFERED_PROVIDERS, PROVIDER_LABEL, PROVIDERS, providerMapsModels, refuserOf, RESIDENCY_LABEL, signsThroughRolesAnywhere } from "@/lib/domain/clients";
import { residencyOf, residencyWords } from "@/lib/bedrock-residency";
import type { CheckReport, CheckRow } from "@/lib/account-check";
import type { AccountCheck } from "@/lib/account-checks";
import { failureWords, readReply, usePollCadence, useReadOnce } from "@/lib/client-data";
import { useLive } from "@/lib/live-client";
import { pricingFor } from "@/lib/provider-pricing";
import { aliasFamilyWords, kiroAliasId, kiroModelId } from "@/lib/kiro-models";
import { momentDayWords } from "@/lib/moment-words";
import { stopperName } from "@/lib/stop-words";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollRegion } from "./ScrollRegion";
import Loading, { ReadFailed } from "./Loading";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";
import { chosenProfile, SignInFailure, SignInSteps, useSignInFlow } from "./KiroSignIn";
import { SIGN_IN_HOLDER_LINE } from "@/lib/kiro-signin-words";

/**
 * The one dialog behind every change to a Claude account (AFK-428, AFK-839):
 * adding one (a name, a provider and only that provider's fields), renaming
 * one, replacing its credential, and Checking it. `NewClientDialog`'s
 * anatomy, as AFK-837's canvas draws Add account.
 *
 * A credential field is a password field and is never filled in: afk does
 * not send a credential back to a browser, so there is nothing to show, and
 * a replaced one is typed fresh.
 */
export type AccountDialogMode =
  | { kind: "add" }
  | { kind: "rename"; account: AccountWithClients }
  | { kind: "token"; account: AccountWithClients }
  | { kind: "check"; account: AccountWithClients }
  | { kind: "tools"; account: AccountWithClients };

function Cmd() {
  return <code className="font-mono">claude setup-token</code>;
}


/** The fields a provider's credential is pasted into. */
type Secret = Record<string, string>;

/**
 * Which credential the form takes: Bedrock's four, or Agent Platform's one,
 * keyless (AFK-1073: the user picked keyless for Google Cloud). Keyless and
 * IAM Roles Anywhere (AFK-2634) paste nothing; their trust is the account's
 * settings.
 */
type CredentialForm = "key" | "iam" | "keyless" | "rolesAnywhere";

function secretReady(provider: AccountProvider, s: Secret, form: CredentialForm): boolean {
  const has = (k: string) => !!s[k]?.trim();
  switch (provider) {
    case "subscription":
      return has("token");
    case "anthropic":
    case "foundry":
    case "kiro":
      return has("apiKey");
    case "bedrock":
      return form === "keyless" || form === "rolesAnywhere" ? true : form === "iam" ? has("accessKeyId") && has("secretAccessKey") : has("bearerToken");
    case "vertex":
      return true;
    case "scripted":
      return false;
  }
}

/** Only the fields the chosen form uses, so a switched-away field never reaches the server. */
function secretBody(provider: AccountProvider, s: Secret, form: CredentialForm): Record<string, string | boolean> {
  switch (provider) {
    case "subscription":
      return { token: s.token ?? "" };
    case "anthropic":
    case "foundry":
    case "kiro":
      return { apiKey: s.apiKey ?? "" };
    case "bedrock":
      return form === "keyless"
        ? { keyless: true }
        : form === "rolesAnywhere"
          ? { rolesAnywhere: true }
          : form === "iam"
            ? { accessKeyId: s.accessKeyId ?? "", secretAccessKey: s.secretAccessKey ?? "" }
            : { bearerToken: s.bearerToken ?? "" };
    case "vertex":
      return { keyless: true };
    case "scripted":
      return {};
  }
}

/** afk's models where its read named none: one array, so the rows keep their identity from render to render. */
const NO_MODELS: { model: string; usedBy: string[] }[] = [];

/** The providers whose accounts have settings of their own to ask for on Add, whether or not they map models (AFK-6738). */
const HAS_SETTINGS: readonly AccountProvider[] = ["bedrock", "vertex", "foundry", "kiro"];

const SAVE_LABEL = {
  add: ["Add", "Adding…"],
  rename: ["Rename", "Renaming…"],
  token: ["Replace", "Replacing…"],
  tools: ["Save", "Saving…"],
} as const;

/** How a session reaches afk's tools (AFK-7507): the tools mode's two choices, as its `Segmented` offers them. */
const TOOLS_WAYS = [
  ["tools", "As tools"],
  ["command", "As a shell command"],
] as const;

export default function AccountDialog({
  mode,
  onClose,
  onSaved,
  onChanged,
}: {
  mode: AccountDialogMode;
  onClose: () => void;
  onSaved: (accounts: AccountWithClients[]) => void;
  /** A change saved while the dialog stays open: a Check's Residency (AFK-2152). */
  onChanged?: (accounts: AccountWithClients[]) => void;
}) {
  const existing = mode.kind === "add" ? null : mode.account;
  const [name, setName] = useState(mode.kind === "rename" ? mode.account.name : "");
  const [byCommand, setByCommand] = useState(mode.kind === "tools" && mode.account.toolsByCommand);
  const [provider, setProvider] = useState<AccountProvider>(existing?.provider ?? "subscription");
  const [secret, setSecret] = useState<Secret>({});
  const [bedrockForm, setBedrockForm] = useState<CredentialForm>("key");
  const [region, setRegion] = useState(existing?.providerSettings.region ?? "");
  const [resource, setResource] = useState(existing?.providerSettings.resource ?? "");
  const [project, setProject] = useState(existing?.providerSettings.project ?? "");
  const [workloadProvider, setWorkloadProvider] = useState(existing?.providerSettings.workloadProvider ?? "");
  const [serviceAccount, setServiceAccount] = useState(existing?.providerSettings.serviceAccount ?? "");
  const [roleArn, setRoleArn] = useState(existing?.providerSettings.roleArn ?? "");
  const [trustAnchorArn, setTrustAnchorArn] = useState(existing?.providerSettings.trustAnchorArn ?? "");
  const [profileArn, setProfileArn] = useState(existing?.providerSettings.profileArn ?? "");
  const [residency, setResidency] = useState<BedrockResidency>(residencyOf(existing?.providerSettings ?? {}));
  const [creditPrice, setCreditPrice] = useState(String(existing?.providerSettings.creditPrice ?? KIRO_CREDIT_PRICE));
  // A Kiro account on Add takes an API key or its holder's sign-in (AFK-8027).
  const [kiroForm, setKiroForm] = useState<"key" | "signIn">("key");
  const [startUrl, setStartUrl] = useState("");
  const [idcRegion, setIdcRegion] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const flow = useSignInFlow();
  const [modelMap, setModelMap] = useState<Record<string, string>>(existing?.modelMap ?? {});
  // The map as stored, which a Check's edits are saved over (AFK-6878).
  const [storedMap, setStoredMap] = useState<Record<string, string>>(existing?.modelMap ?? {});
  // The stored map as a Check's answer last left it, for merging that answer under a person's unsaved edits.
  const storedRef = useRef(storedMap);
  // A Kiro account's pins and afk's moves as stored (AFK-7346), and the aliases a person typed in or set following
  // again since: what Save map or Add sends as `pinned` and `followed`.
  const [pins, setPins] = useState<Record<string, ModelPin>>(existing?.providerSettings.pinned ?? {});
  const [moves, setMoves] = useState<Record<string, ModelMove>>(existing?.providerSettings.moved ?? {});
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [following, setFollowing] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  // An Admin's at All clients, as the routes' needs say.
  const ALL = { kind: "all" } as const;
  const one = mode.kind === "add" ? "/api/accounts/account" : `/api/accounts/${encodeURIComponent(mode.account.id)}`;
  const check = useWrite("POST", mode.kind === "check" ? `${one}/check` : "/api/accounts/check", ALL);
  const patch = useWrite("PATCH", one, ALL);
  const create = useWrite("POST", "/api/accounts", ALL);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const maps = providerMapsModels(provider);
  const form: CredentialForm = provider === "vertex" ? "keyless" : provider === "bedrock" ? bedrockForm : "key";
  const keyless = form === "keyless";
  const rolesAnywhere = form === "rolesAnywhere";
  // A keyless credential's trust: the role Bedrock assumes, Agent Platform's provider (AFK-1073); and a Roles
  // Anywhere one's, its trust anchor, profile and role (AFK-2634).
  const trustReady = rolesAnywhere
    ? !!trustAnchorArn.trim() && !!profileArn.trim() && !!roleArn.trim()
    : !keyless || !!(provider === "vertex" ? workloadProvider : roleArn).trim();
  const asksName = mode.kind === "add" || mode.kind === "rename";
  const asksSecret = mode.kind === "add" || mode.kind === "token";
  // The provider's own settings, asked on Add whether or not it maps models (AFK-6738); the map only where it does.
  const asksShape = mode.kind === "add" && HAS_SETTINGS.includes(provider);
  const asksMap = mode.kind === "add" && maps;
  // A stored account's map is edited from its Check (AFK-6878), and saved apart from the Check.
  const editsMap = mode.kind === "check" && maps;
  const kiro = provider === "kiro";
  // Add › Kiro › Sign in (AFK-8027): no key and no Region of Kiro's, which the profile gives; the flow runs on afk.
  const signingIn = mode.kind === "add" && kiro && kiroForm === "signIn";
  const flowOpen = signingIn && !!flow.view && flow.view.state !== "ended";
  const signInProfile = chosenProfile(flow.view, picked);
  // A stored account's own noun, so one on a sign-in says *sign-in* rather than its provider's *key* (AFK-10455).
  const noun = existing ? accountCredentialNoun(existing) : signingIn ? "sign-in" : credentialNoun(provider);
  // An alias row a person typed into, holding an ID that differs from the stored map's, is pinned once saved (AFK-7346).
  const pinning = (model: string) =>
    kiro && aliasFamilyWords(model) !== null && touched.has(model) && !!modelMap[model]?.trim() && (mode.kind === "add" || modelMap[model] !== storedMap[model]);
  const pinnedNow = Object.keys(modelMap).filter(pinning);
  const unsaved = editsMap && (!sameMap(modelMap, storedMap) || following.size > 0);
  // afk's models for Add's table, the same on every provider: afk's own calls run on a Kiro account too (AFK-7009).
  // Only a provider with IDs of its own asks for one; a failed read says why in the table's place (AFK-8509).
  const afkModels = useReadOnce<{ models?: { model: string; usedBy: string[] }[] }>(asksMap ? "/api/accounts/check" : null);
  const afkRows = afkModels.data ? (afkModels.data.models ?? NO_MODELS) : null;
  const ready =
    (mode.kind !== "tools" || byCommand !== mode.account.toolsByCommand) &&
    (!asksName || !!name.trim()) &&
    (!asksSecret || signingIn || (secretReady(provider, secret, form) && trustReady)) &&
    (!asksShape || !!(provider === "foundry" ? resource : signingIn ? startUrl.trim() && idcRegion : region).trim()) &&
    (!asksShape || provider !== "vertex" || !!project.trim()) &&
    (!asksShape || provider !== "kiro" || Number(creditPrice) > 0);

  // A Kiro account's map starts filled by Kiro's naming (AFK-6738): each of afk's models as the Kiro ID it runs as.
  // Filled as the rows first render, so no field draws empty before it (AFK-8509 reads the rows in the render they arrive).
  const [filledFor, setFilledFor] = useState<typeof afkRows>(null);
  const fillFor = asksMap && kiro ? afkRows : null;
  if (fillFor !== filledFor) {
    setFilledFor(fillFor);
    if (fillFor) {
      setModelMap((m) => {
        const filled = { ...m };
        for (const { model } of fillFor) {
          const id = kiroModelId(model);
          if (id && !filled[model]) filled[model] = id;
        }
        return filled;
      });
    }
  }

  /** The settings the form shapes: each provider's own, and a keyless credential's trust. */
  function providerSettings(): Record<string, string> {
    if (provider === "foundry") return { resource: resource.trim() };
    if (provider === "kiro") return { region: region.trim(), creditPrice: creditPrice.trim() };
    if (provider === "vertex") {
      return { region: region.trim(), project: project.trim(), workloadProvider: workloadProvider.trim(), serviceAccount: serviceAccount.trim() };
    }
    if (rolesAnywhere) {
      return { region: region.trim(), residency, trustAnchorArn: trustAnchorArn.trim(), profileArn: profileArn.trim(), roleArn: roleArn.trim() };
    }
    return { region: region.trim(), residency, ...(keyless ? { roleArn: roleArn.trim() } : {}) };
  }

  function draftBody() {
    return {
      name: name.trim(),
      provider,
      ...secretBody(provider, secret, form),
      ...(HAS_SETTINGS.includes(provider) ? { providerSettings: providerSettings() } : {}),
      ...(maps ? { modelMap } : {}),
      ...(kiro && pinnedNow.length > 0 ? { pinned: pinnedNow } : {}),
    };
  }

  /** Take a stored map as the stored one, keeping each entry a person changed and hasn't saved (AFK-7346). */
  function takeStored(stored: { modelMap: Record<string, string>; pinned?: Record<string, ModelPin>; moved?: Record<string, ModelMove> }) {
    const was = storedRef.current;
    setModelMap((m) => {
      const next = { ...stored.modelMap };
      for (const k of new Set([...Object.keys(m), ...Object.keys(was)])) {
        if ((m[k] ?? "") === (was[k] ?? "")) continue;
        if (m[k]) next[k] = m[k];
        else delete next[k];
      }
      return next;
    });
    storedRef.current = stored.modelMap;
    setStoredMap(stored.modelMap);
    setPins(stored.pinned ?? {});
    setMoves(stored.moved ?? {});
  }

  /** An alias row set following the seat's newest again: its newest where a Check read the seat, else as stored, else empty for Check to fill. */
  function followNewest(model: string) {
    const newest = report?.catalogue ? kiroAliasId(model, report.catalogue.map((m) => m.id)) : null;
    setTouched((t) => new Set([...t].filter((m) => m !== model)));
    setFollowing((f) => new Set([...f, model]));
    setModelMap((m) => {
      const next = { ...m };
      const id = newest ?? storedMap[model];
      if (id) next[model] = id;
      else delete next[model];
      return next;
    });
  }

  async function runCheck() {
    if (!check) return;
    setChecking(true);
    setError(null);
    setReport(null);
    setWatching(null);
    // A Check answers at once and runs on in afk, read back below while it runs: a stored account's by its id
    // (AFK-4711), a draft's by an id minted for this press (AFK-7878).
    const body = mode.kind === "check" ? { background: true } : { ...draftBody(), background: true, checkId: newDraftId() };
    const res = await check<{ error?: string; check?: AccountCheck | null }>({ body });
    if (!res.ok || !res.data.check) {
      setChecking(false);
      setError(res.line ?? failureWords(res.status, "", ""));
      return;
    }
    takeCheck(res.data.check);
  }

  /** The check as afk holds it: still running, its report, or why it didn't finish. */
  function takeCheck(c: AccountCheck) {
    setWatching(c.startedAt);
    if (c.state === "checking") return;
    taken.current = draftId.current;
    setChecking(false);
    if (c.state === "failed") setError(c.error);
    else takeReport(c.report);
  }

  function takeReport(next: CheckReport) {
    setReport(next);
    // A Check that moved a stored Kiro account's aliases answers with the map as stored after (AFK-7346).
    if (editsMap && next.stored) takeStored(next.stored);
    // A Kiro account's aliases its map leaves out, filled with the seat's newest of their family (AFK-6738), on a
    // stored account too, where nothing is stored until Save map (AFK-6878).
    const suggested = next.suggested;
    if ((mode.kind === "add" || editsMap) && suggested) setModelMap((m) => ({ ...suggested, ...m }));
  }

  // While a check runs, it is read back from afk: pushed, and polled as a fallback (AFK-4711).
  // Only the check this dialog started or joined is taken, never an older one still kept.
  const [watching, setWatching] = useState<string | null>(null);
  // A draft's check (AFK-7878) by the id its press minted: afk hands over how it ended once, then drops it.
  const draftId = useRef<string | null>(null);
  const taken = useRef<string | null>(null);
  const newDraftId = () => (draftId.current = crypto.randomUUID());
  const reading = checking && watching !== null;
  const readCheck = async () => {
    const id = draftId.current;
    const url = mode.kind === "check" ? `${one}/check` : id ? `/api/accounts/check?check=${id}` : null;
    if (!url) return;
    const res = await fetch(url).then(readReply<{ check: AccountCheck | null }>, () => null);
    if (!res?.ok) return;
    // A push and a poll may both have been out: the first took how a draft's check ended, and afk dropped it.
    if (mode.kind === "add" && (taken.current === id || draftId.current !== id)) return;
    const c = res.data.check;
    if (!c) {
      setChecking(false);
      setError("afk lost this check as it restarted. Check again.");
      return;
    }
    if (watching && c.startedAt >= watching) takeCheck(c);
  };
  const latestRead = useRef(readCheck);
  latestRead.current = readCheck;
  const live = useLive(reading ? readCheck : null);
  const cadence = usePollCadence(live);
  // Read once as soon as useLive's effect above has subscribed: a check that ended before then sent its nudge to
  // nobody, and the poll's minute would be the first to see it (AFK-7875).
  useEffect(() => {
    if (!reading) return;
    void latestRead.current();
  }, [reading]);
  useEffect(() => {
    if (!reading) return;
    const timer = setInterval(() => void latestRead.current(), cadence);
    return () => clearInterval(timer);
  }, [reading, cadence]);

  /** A stored account's map, edited on its Check (AFK-6878): saved, then Checked again. */
  async function saveMap() {
    if (mode.kind !== "check" || !patch) return;
    setError(null);
    setSaving(true);
    const res = await patch<{ error?: string; accounts: AccountWithClients[] }>({
      body: { modelMap, ...(kiro ? { pinned: pinnedNow, followed: [...following] } : {}) },
    }).finally(() => setSaving(false));
    if (!res.ok) {
      setError(res.line);
      return;
    }
    const account = res.data.accounts.find((a) => a.id === mode.account.id);
    const saved = account?.modelMap ?? modelMap;
    storedRef.current = saved;
    setStoredMap(saved);
    setModelMap(saved);
    setPins(account?.providerSettings.pinned ?? {});
    setMoves(account?.providerSettings.moved ?? {});
    setTouched(new Set());
    setFollowing(new Set());
    onChanged?.(res.data.accounts);
    await runCheck();
  }

  // A stored account is Checked as its dialog opens: that is all the dialog is
  // for. Once, though an effect may run twice: each Check spends a turn.
  const checkedOnOpen = useRef(false);
  useEffect(() => {
    if (mode.kind !== "check" || checkedOnOpen.current) return;
    checkedOnOpen.current = true;
    void runCheck();
  }, []);

  /** A stored Bedrock account's Residency, changed from its Check (AFK-2152): saved, then Checked again. */
  async function changeResidency(next: BedrockResidency) {
    if (mode.kind !== "check" || next === residency || !patch) return;
    const was = residency;
    setResidency(next);
    setError(null);
    // The picker locks while the change is out, as it does while the Check runs (AFK-4644).
    setSaving(true);
    const res = await patch<{ error?: string; accounts: AccountWithClients[] }>({
      body: { providerSettings: { ...mode.account.providerSettings, residency: next } },
    }).finally(() => setSaving(false));
    if (!res.ok) {
      setResidency(was);
      setError(res.line);
      return;
    }
    onChanged?.(res.data.accounts);
    await runCheck();
  }

  /** Sign in at the profiles: the account is added with its holder's sign-in, as Add with a key adds one. */
  async function addSignedIn() {
    if (!signInProfile) return;
    const { name: n, providerSettings: settings, modelMap: map, pinned } = draftBody() as { name: string; providerSettings?: Record<string, string>; modelMap?: Record<string, string>; pinned?: string[] };
    const next = await flow.end({ profileArn: signInProfile, name: n, providerSettings: { creditPrice: settings?.creditPrice }, modelMap: map, ...(pinned ? { pinned } : {}) });
    if (next) onSaved(next);
  }

  async function save() {
    const send = mode.kind === "add" ? create : patch;
    if (mode.kind === "check" || !send) return;
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string; accounts: AccountWithClients[] }>({
      body:
        mode.kind === "add"
          ? draftBody()
          : {
              ...(asksName ? { name: name.trim() } : {}),
              ...(mode.kind === "tools" ? { toolsByCommand: byCommand } : {}),
              ...(asksSecret ? secretBody(provider, secret, form) : {}),
              // Replacing a key with keyless, or with Roles Anywhere, names the trust in the same write.
              ...(asksSecret && (keyless || rolesAnywhere) ? { providerSettings: { ...existing?.providerSettings, ...providerSettings() } } : {}),
            },
    });
    if (!res.ok) {
      setError(res.line);
      setSaving(false);
      return;
    }
    onSaved(res.data.accounts);
  }

  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setSecret((s) => ({ ...s, [k]: e.target.value }));
    setReport(null);
  };

  const title =
    mode.kind === "add"
      ? "Add a model account"
      : mode.kind === "rename"
        ? "Rename account"
        : mode.kind === "token"
          ? `Replace ${noun} · ${mode.account.name}`
          : mode.kind === "tools"
            ? `How sessions on ${mode.account.name} reach afk's tools`
            : `Check · ${mode.account.name}`;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className={mode.kind === "add" || mode.kind === "check" ? "sm:max-w-xl" : undefined}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {mode.kind !== "tools" && (
          <DialogDescription className="text-xs">
            {mode.kind === "add" &&
              (signingIn
                ? "Where this account's sessions reach Kiro, and who pays for them. Your sign-in goes into afk's secret store and is never shown. Then pick this account on each client that should run on it."
                : rolesAnywhere
                ? "Where this account's sessions reach Claude, and who pays for them. No key is stored: your AWS account trusts this installation's CA for this account. Then pick this account on each client that should run on it."
                : keyless
                ? "Where this account's sessions reach Claude, and who pays for them. No key is stored: your cloud trusts afk's issuer for this account. Then pick this account on each client that should run on it."
                : "Where this account's sessions reach Claude, and who pays for them. The key goes into afk's secret store and is never shown again. Then pick this account on each client that should run on it.")}
            {mode.kind === "rename" && "The name is what Settings, the client page and a refused-key push call it."}
            {mode.kind === "token" &&
              (provider === "subscription" ? (
                <>
                  Paste a fresh token from <Cmd />, run while signed in to this account. The next session to start
                  uses it. Sessions already running keep the old one until they are revived.
                </>
              ) : (
                `Paste a fresh ${PROVIDER_LABEL[provider]} key. The next session to start uses it. Sessions already running keep the old one until they are revived.`
              ))}
            {mode.kind === "check" &&
              (provider === "kiro"
                ? `Whether ${mode.account.name} can run each of afk's models: mapped, and served by its Kiro seat. Check queries Kiro, and spends no turn.`
                : `Whether ${mode.account.name} can run each of afk's models: mapped, served, and with auto mode. Check spends one short turn.`)}
          </DialogDescription>
          )}
        </DialogHeader>

        {asksName && (
          <Field label={mode.kind === "add" ? "Name" : undefined}>
            <Input
              autoFocus
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name, e.g. Acme"
            />
          </Field>
        )}

        {mode.kind === "tools" && (
          <Field>
            <Segmented
              label="How sessions reach afk's tools"
              options={TOOLS_WAYS}
              value={byCommand ? "command" : "tools"}
              onChange={(way) => setByCommand(way === "command")}
            />
            <p className="text-2xs text-muted-foreground">
              Sessions that start after you save use this. Sessions already running keep what they started with, when
              revived too.
            </p>
          </Field>
        )}

        {mode.kind === "add" && (
          <Field label="Provider">
            <Segmented
              label="Provider"
              options={OFFERED_PROVIDERS.map((p) => [p, PROVIDER_LABEL[p]] as const)}
              value={provider}
              onChange={(p) => {
                setProvider(p);
                setSecret({});
                // Each provider names models its own way, so a map typed for one is no map for another.
                if (p !== provider) setModelMap({});
                setReport(null);
              }}
            />
            <p className="text-2xs text-muted-foreground">{PROVIDERS[provider].hint}</p>
          </Field>
        )}

        {asksShape && provider === "vertex" && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="Project">
              <Input
                value={project}
                onChange={(e) => {
                  setProject(e.target.value);
                  setReport(null);
                }}
                placeholder="Project ID"
                className="font-mono"
              />
            </Field>
            <Field label="Region">
              <Input
                value={region}
                onChange={(e) => {
                  setRegion(e.target.value);
                  setReport(null);
                }}
                placeholder="e.g. global"
                className="font-mono"
              />
            </Field>
          </div>
        )}

        {asksShape && provider === "bedrock" && (
          <div className="flex flex-col gap-1.5">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Region">
                <Input
                  value={region}
                  onChange={(e) => {
                    setRegion(e.target.value);
                    setReport(null);
                  }}
                  placeholder="e.g. eu-west-2"
                  className="font-mono"
                />
              </Field>
              <Field label="Residency">
                <ResidencySelect
                  value={residency}
                  onChange={(v) => {
                    setResidency(v);
                    setReport(null);
                  }}
                />
              </Field>
            </div>
            <ResidencyHint residency={residency} region={region.trim()} />
          </div>
        )}

        {mode.kind === "check" && provider === "bedrock" && (
          <Field label="Residency">
            <ResidencySelect value={residency} onChange={(v) => void changeResidency(v)} disabled={checking || saving || !patch} />
            <ResidencyHint residency={residency} region={mode.account.providerSettings.region ?? ""} />
          </Field>
        )}

        {asksShape && provider === "kiro" && (
          <Field label="Credential">
            <Segmented
              label="Kiro credential"
              options={[
                ["key", "API key"],
                ["signIn", "Sign in"],
              ]}
              value={kiroForm}
              onChange={(v) => {
                // The credential stays as it is while a sign-in runs on it.
                if (flowOpen) return;
                setKiroForm(v);
                setReport(null);
              }}
            />
          </Field>
        )}

        {asksShape && signingIn && (
          <fieldset disabled={flowOpen} className="flex flex-col gap-1.5">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Start URL">
                <Input aria-label="Start URL" value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://<name>.awsapps.com/start" className="font-mono" />
              </Field>
              <Field label="Identity Center region">
                <Input aria-label="Identity Center region" value={idcRegion} onChange={(e) => setIdcRegion(e.target.value)} placeholder="e.g. eu-west-2" className="font-mono" />
              </Field>
            </div>
            <Field label="Price per credit">
              <Input
                aria-label="Price per credit"
                inputMode="decimal"
                value={creditPrice}
                onChange={(e) => setCreditPrice(e.target.value)}
                placeholder={String(KIRO_CREDIT_PRICE)}
                className="font-mono"
              />
            </Field>
            <p className="text-2xs text-muted-foreground">{SIGN_IN_HOLDER_LINE}</p>
          </fieldset>
        )}

        {signingIn && flow.view && <SignInSteps view={flow.view} profileArn={signInProfile} onProfile={setPicked} />}
        {signingIn && <SignInFailure flow={flow} />}

        {asksShape && provider === "kiro" && !signingIn && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="Region">
              <Input
                aria-label="Region"
                value={region}
                onChange={(e) => {
                  setRegion(e.target.value);
                  setReport(null);
                }}
                placeholder="e.g. eu-central-1"
                className="font-mono"
              />
            </Field>
            <Field label="Price per credit">
              <Input
                aria-label="Price per credit"
                inputMode="decimal"
                value={creditPrice}
                onChange={(e) => setCreditPrice(e.target.value)}
                placeholder={String(KIRO_CREDIT_PRICE)}
                className="font-mono"
              />
            </Field>
          </div>
        )}

        {asksShape && provider === "foundry" && (
          <Field label="Resource">
            <Input
              value={resource}
              onChange={(e) => {
                setResource(e.target.value);
                setReport(null);
              }}
              placeholder="e.g. northwind-claude"
              className="font-mono"
            />
            <p className="text-2xs text-muted-foreground">
              The name in the endpoint, https://<span className="font-mono">name</span>.services.ai.azure.com. Map each
              model below to a deployment&apos;s name.
            </p>
          </Field>
        )}

        {asksSecret && provider === "subscription" && (
          <Field label={mode.kind === "add" ? "Token" : undefined}>
            <Secret value={secret.token} onChange={set("token")} placeholder="Token from claude setup-token" autoFocus={!asksName} />
            {mode.kind === "add" && (
              <p className="text-2xs text-muted-foreground">
                Run <Cmd /> while signed in to the account, and paste the token it prints.
              </p>
            )}
          </Field>
        )}

        {asksSecret && (provider === "anthropic" || provider === "foundry" || provider === "kiro") && !signingIn && (
          <Field label={mode.kind === "add" ? "API key" : undefined}>
            <Secret value={secret.apiKey} onChange={set("apiKey")} placeholder="API key" autoFocus={!asksName} />
            {provider === "anthropic" && (
              <p className="text-2xs text-muted-foreground">
                From the Console&apos;s API keys page. Set the workspace&apos;s spend limit there too, so the provider
                stops spend even when afk can&apos;t.
              </p>
            )}
          </Field>
        )}

        {asksSecret && provider === "bedrock" && (
          <Field label={mode.kind === "add" ? "Credential" : undefined}>
            <Segmented
              label="Bedrock credential"
              options={[
                ["key", "Bedrock API key"],
                ["iam", "IAM credentials"],
                ["keyless", "Keyless"],
                ["rolesAnywhere", "IAM Roles Anywhere"],
              ]}
              value={bedrockForm}
              onChange={(v) => {
                setBedrockForm(v);
                setReport(null);
              }}
            />
            {bedrockForm === "rolesAnywhere" ? (
              <RolesAnywhereFields
                trustAnchorArn={trustAnchorArn}
                profileArn={profileArn}
                roleArn={roleArn}
                onChange={(field, v) => {
                  ({ trustAnchorArn: setTrustAnchorArn, profileArn: setProfileArn, roleArn: setRoleArn })[field](v);
                  setReport(null);
                }}
              />
            ) : bedrockForm === "keyless" ? (
              <Input
                value={roleArn}
                onChange={(e) => {
                  setRoleArn(e.target.value);
                  setReport(null);
                }}
                placeholder="IAM role ARN, arn:aws:iam::<account>:role/<name>"
                className="font-mono"
              />
            ) : bedrockForm === "iam" ? (
              <div className="grid grid-cols-2 gap-2">
                <Secret value={secret.accessKeyId} onChange={set("accessKeyId")} placeholder="Access key ID" />
                <Secret value={secret.secretAccessKey} onChange={set("secretAccessKey")} placeholder="Secret access key" />
              </div>
            ) : (
              <Secret value={secret.bearerToken} onChange={set("bearerToken")} placeholder="Bedrock API key" />
            )}
            <p className="text-2xs text-muted-foreground">
              {bedrockForm === "rolesAnywhere"
                ? rolesAnywhereHint(existing)
                : bedrockForm === "keyless"
                ? "No key stored anywhere. Sessions assume this role on short-lived tokens afk issues, which your AWS account trusts through an IAM OIDC identity provider for afk's issuer. Once it's added, Check shows the subject the role's trust policy must allow."
                : bedrockForm === "iam"
                  ? "For an organisation that denies Bedrock API keys. Sessions sign in with these keys alone, through a short-lived session afk mints, never with AWS credentials a product hands them."
                  : "From the Bedrock console's API keys page. Sessions sign in with this key alone, never with AWS credentials a product hands them."}
            </p>
          </Field>
        )}

        {asksSecret && provider === "vertex" && (
          <Field label={mode.kind === "add" ? "Keyless sign-in" : undefined}>
            <Input
              value={workloadProvider}
              onChange={(e) => {
                setWorkloadProvider(e.target.value);
                setReport(null);
              }}
              placeholder="projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<id>"
              className="font-mono"
            />
            <Input
              value={serviceAccount}
              onChange={(e) => {
                setServiceAccount(e.target.value);
                setReport(null);
              }}
              placeholder="Service account to impersonate (optional)"
              className="font-mono"
            />
            <p className="text-2xs text-muted-foreground">
              No key stored anywhere. The Workload Identity provider trusts afk&apos;s issuer; grant Vertex AI User to
              the account&apos;s subject, or to the service account it impersonates. Once it&apos;s added, Check shows
              the subject.
            </p>
          </Field>
        )}

        {mode.kind === "check" &&
          (signsThroughRolesAnywhere(mode.account) ? <RolesAnywhereTrust report={report} /> : <KeylessTrust account={mode.account} />)}

        {(asksMap || report) && (
          <ModelTable
            provider={provider}
            models={afkRows}
            failure={afkModels.failure}
            report={report}
            modelMap={modelMap}
            editable={asksMap || editsMap}
            follow={
              kiro
                ? {
                    pins,
                    moves,
                    following,
                    pinning,
                    pending: mode.kind === "add" ? "once you add the account" : "once you save the map",
                    onFollow: followNewest,
                  }
                : null
            }
            onMap={(model, id) => {
              setModelMap((m) => ({ ...m, [model]: id }));
              setTouched((t) => new Set([...t, model]));
              setFollowing((f) => new Set([...f].filter((m) => m !== model)));
              // A draft's Check is of the map as typed; a stored account's reads the stored map until it's saved.
              if (!editsMap) setReport(null);
            }}
          />
        )}
        {unsaved && report && (
          <p className="text-2xs text-muted-foreground">The map isn&apos;t saved: Check reads the stored map until you save it.</p>
        )}

        {checking && <p className="text-2xs text-muted-foreground">Checking… a refused {noun} can take a minute to say so.</p>}
        {report && <CheckSummary report={report} noun={noun} refuser={refuserOf(provider)} />}
        <PressRefusal line={error} />

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {mode.kind === "check" ? "Close" : "Cancel"}
          </Button>
          {(mode.kind === "add" || mode.kind === "check") && !signingIn && (
            <Button variant="outline" onClick={runCheck} disabled={!check || checking || (mode.kind === "add" && !ready)}>
              {checking ? "Checking…" : report ? "Check again" : "Check"}
            </Button>
          )}
          {editsMap && (
            <Button onClick={saveMap} disabled={!patch || saving || checking || !unsaved}>
              {saving ? "Saving…" : "Save map"}
            </Button>
          )}
          {signingIn ? (
            flow.view?.state === "profiles" ? (
              <Button onClick={() => void addSignedIn()} disabled={flow.busy || !signInProfile || !ready}>
                {SAVE_LABEL.add[flow.busy ? 1 : 0]}
              </Button>
            ) : (
              <Button onClick={() => void flow.begin({ startUrl: startUrl.trim(), idcRegion: idcRegion.trim() })} disabled={flow.busy || flowOpen || !flow.canStart || !ready}>
                {flow.view?.state === "ended" ? "Start again" : "Sign in"}
              </Button>
            )
          ) : (
            mode.kind !== "check" && (
              <Button onClick={save} disabled={!(mode.kind === "add" ? create : patch) || saving || !ready}>
                {SAVE_LABEL[mode.kind][saving ? 1 : 0]}
              </Button>
            )
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A Bedrock account on IAM Roles Anywhere (AFK-2634): its trust anchor,
 * profile and role, then this installation's CA certificate, which the trust
 * anchor names, to download. Region is the account's own, above.
 */
function RolesAnywhereFields({
  trustAnchorArn,
  profileArn,
  roleArn,
  onChange,
}: {
  trustAnchorArn: string;
  profileArn: string;
  roleArn: string;
  onChange: (field: "trustAnchorArn" | "profileArn" | "roleArn", value: string) => void;
}) {
  // Only a 404 says the installation has made none; any other failure says why (AFK-8509).
  const ca = useReadOnce<string>("/api/accounts/roles-anywhere-ca", { text: true });
  const arn = (field: "trustAnchorArn" | "profileArn" | "roleArn", label: string, value: string, example: string) => (
    <Field label={label}>
      <Input aria-label={label} value={value} onChange={(e) => onChange(field, e.target.value)} placeholder={example} className="font-mono" />
    </Field>
  );
  return (
    <div className="flex flex-col gap-2">
      {arn("trustAnchorArn", "Trust anchor ARN", trustAnchorArn, "arn:aws:rolesanywhere:<region>:<account>:trust-anchor/<id>")}
      {arn("profileArn", "Profile ARN", profileArn, "arn:aws:rolesanywhere:<region>:<account>:profile/<id>")}
      {arn("roleArn", "Role ARN", roleArn, "arn:aws:iam::<account>:role/<name>")}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">This installation&apos;s CA certificate</span>
        {ca.data !== null ? (
          <Button variant="outline" size="sm" nativeButton={false} render={<a href="/api/accounts/roles-anywhere-ca" download="afk-installation-ca.pem" />}>
            Download
          </Button>
        ) : ca.missing ? (
          <span className="text-2xs text-muted-foreground">Not made on this installation yet</span>
        ) : ca.failure !== null ? (
          <ReadFailed inline failure={ca.failure} name="This installation's CA certificate" className="text-2xs" />
        ) : (
          <span className="text-2xs text-muted-foreground">…</span>
        )}
      </div>
    </div>
  );
}

/** Add's hint for IAM Roles Anywhere: who it is for, and what afk's own calls for its sessions run on (AFK-11303). */
function rolesAnywhereHint(existing: AccountWithClients | null): string {
  const subject = `cell:hub account:${existing?.id ?? "<id>"}`;
  return `For an installation outside AWS whose organisation forbids long-lived keys. afk's own calls for this account's sessions run on it too, signed by afk's server as ${subject}, the subject Check signs as, so they fail where Check's trade is refused.`;
}

/**
 * The subjects a Roles Anywhere account's role must trust (AFK-2634), as its
 * Check names them, and what afk's own calls for its sessions run on: this
 * account, signed as the hub's subject, Check's own (AFK-11303).
 */
function RolesAnywhereTrust({ report }: { report: { subjects?: string[]; refused?: boolean } | null }) {
  const subjects = report?.subjects;
  if (!subjects?.length) return null;
  const refused = !!report?.refused;
  const hub = subjects.find((s) => s.startsWith("cell:hub "));
  return (
    <>
      <p className="text-2xs text-muted-foreground">
        The role trusts these subjects alone, through the trust anchor:{" "}
        {subjects.map((s, i) => (
          <span key={s}>
            {i > 0 && ", "}
            <span className="font-mono">{s}</span>
          </span>
        ))}
        .
      </p>
      {hub && (
        <p className="text-2xs text-muted-foreground">
          afk&apos;s own calls for this account&apos;s sessions run on it, signed by afk&apos;s server as <span className="font-mono">{hub}</span>
          {refused ? ", so they fail until the trade Check makes is let through." : ", as Check is, and fail wherever Check's trade is refused."}
        </p>
      )}
    </>
  );
}

/**
 * What a keyless account's cloud must trust (AFK-1073): afk's issuer, and
 * this account's subject. Every account afk serves shares the issuer, so a
 * trust that doesn't name the subject would take any of them.
 */
function KeylessTrust({ account }: { account: AccountWithClients }) {
  const trusted = account.providerSettings.workloadProvider || account.providerSettings.roleArn;
  const read = useReadOnce<{ issuer?: string }>(trusted ? "/api/issuer" : null);
  if (!trusted) return null;
  const issuer = read.data?.issuer ?? null;
  return (
    <>
      <p className="text-2xs text-muted-foreground">
        {/* Its waiting word only while the read runs: once it has failed, the sentence names afk's issuer without it (AFK-8509). */}
        Your cloud trusts {issuer === null && read.failure !== null ? "afk's issuer" : <>the issuer <span className="font-mono">{issuer ?? "…"}</span></>} for the subject{" "}
        <span className="font-mono">account:{account.id}</span>
        {account.provider === "bedrock" ? ", audience sts.amazonaws.com." : "."}
      </p>
      {/* Beside the sentence, never inside it: why the issuer couldn't be read (AFK-8509). */}
      {read.failure !== null && <ReadFailed failure={read.failure} name="afk's issuer" className="text-2xs" />}
    </>
  );
}

function Field({ label, children }: { label?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      {label && <span className="text-xs font-medium">{label}</span>}
      {children}
    </div>
  );
}

function Secret({
  value,
  onChange,
  placeholder,
  autoFocus,
}: {
  value: string | undefined;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  placeholder: string;
  autoFocus?: boolean;
}) {
  return (
    <Input
      autoFocus={autoFocus}
      type="password"
      autoComplete="off"
      spellCheck={false}
      value={value ?? ""}
      onChange={onChange}
      placeholder={placeholder}
      className="font-mono"
    />
  );
}

/** Two maps alike once blank entries are dropped and IDs trimmed, as the route stores them. */
function sameMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const kept = (m: Record<string, string>) =>
    Object.entries(m)
      .map(([k, v]) => [k, v.trim()] as const)
      .filter(([, v]) => v)
      .sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify(kept(a)) === JSON.stringify(kept(b));
}

/** A row of mutually exclusive choices, as the canvas draws the provider picker. */
/** Where a Bedrock account's calls may go (AFK-2152): one select, Geography by default. */
function ResidencySelect({
  value,
  onChange,
  disabled,
}: {
  value: BedrockResidency;
  onChange: (v: BedrockResidency) => void;
  disabled?: boolean;
}) {
  return (
    <Select
      items={RESIDENCY_LABEL}
      value={value}
      onValueChange={(v) => onChange(v as BedrockResidency)}
      disabled={disabled}
    >
      <SelectTrigger aria-label="Residency" className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {BEDROCK_RESIDENCIES.map((r) => (
          <SelectItem key={r} value={r}>
            {RESIDENCY_LABEL[r]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Each mode in words before a Region is given. */
const RESIDENCY_UNPLACED: Record<BedrockResidency, string> = {
  in_region: "In-Region: calls stay in the Region called",
  geography: "Geography: calls stay within the Region's geography, as an eu. profile does from an EU Region",
  global: "Global: any Region",
};

/** What the mode allows from the Region, and that Check and every spawn hold the map to it. */
function ResidencyHint({ residency, region }: { residency: BedrockResidency; region: string }) {
  return (
    <p className="text-2xs text-muted-foreground">
      {region ? residencyWords(residency, region) : RESIDENCY_UNPLACED[residency]}.{" "}
      {residency === "global"
        ? "Calls may go to any Region, global. profiles included."
        : "A mapped model whose calls may go further is refused, by Check and when a session starts."}
    </p>
  );
}

/**
 * afk's models as this account runs them: the map's rows, editable on an
 * account with IDs of its own, while it's added or from its Check
 * (AFK-6878), and Check's answers beside each. A row that would stop a
 * session is shaded.
 */
function ModelTable({
  provider,
  models,
  failure,
  report,
  modelMap,
  editable,
  follow,
  onMap,
}: {
  provider: AccountProvider;
  models: { model: string; usedBy: string[] }[] | null;
  /** Why afk's models couldn't be read, in failureLine's words, while there are none to draw (AFK-8509). */
  failure: string | null;
  report: CheckReport | null;
  modelMap: Record<string, string>;
  editable: boolean;
  /** On a Kiro account, whether each alias row follows the seat's newest (AFK-7346); null elsewhere. */
  follow: FollowState | null;
  onMap: (model: string, id: string) => void;
}) {
  const rows: CheckRow[] = report?.rows ?? (models ?? []).map((m) => ({ ...m, mapped: null, served: null, autoMode: null }));
  const yesNo = (v: boolean | null) =>
    v === null ? (
      <span className="text-muted-foreground">n/a</span>
    ) : v ? (
      <span className="text-success">Yes</span>
    ) : (
      <span className="text-warning">No</span>
    );
  const own = providerMapsModels(provider);
  // Auto mode is Claude Code's, which a Kiro seat doesn't run (AFK-6738).
  const autoMode = provider !== "kiro";
  const fieldHead = own ? `${PROVIDER_LABEL[provider]} model` : "Runs as";
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium">
        Models{" "}
        <span className="font-normal text-muted-foreground">
          What each of afk&apos;s models runs as{own ? ` on ${PROVIDER_LABEL[provider]}` : ""}
        </span>
      </span>
      {/* Until afk's models answer, the table's place reads Loading…, or why they couldn't be read (AFK-8509), never a head with no rows. */}
      {!report && models === null ? (
        <Loading failure={failure} name="afk's models" className="text-xs" />
      ) : (
      /* Below `lg` each model is a row of its own, its cells stacked and its field the row's width (AFK-7675); the roles keep it a table. */
      <ScrollRegion label="Models" className="overflow-x-auto rounded-md border border-border text-xs">
        <table role="table" className="w-full max-lg:block">
          <thead role="rowgroup" className="text-2xs text-muted-foreground max-lg:sr-only">
            <tr role="row" className="border-b border-border">
              <th role="columnheader" className="px-2.5 py-1.5 text-left font-normal">afk&apos;s model</th>
              <th role="columnheader" className="px-2.5 py-1.5 text-left font-normal">{fieldHead}</th>
              <th role="columnheader" className="px-2.5 py-1.5 text-left font-normal">Served</th>
              {autoMode && <th role="columnheader" className="px-2.5 py-1.5 text-left font-normal">Auto mode</th>}
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-lg:block">
            {rows.map((row) => {
              const bad = !!report && (!row.mapped || row.served === false || !!row.outside);
              // Until Check answers, a stacked row has no Served or Auto mode line, since each would read only a dash.
              const answers = report ? "" : "max-lg:hidden";
              return (
                <tr
                  key={row.model}
                  role="row"
                  className={`border-b border-border last:border-0 max-lg:flex max-lg:flex-wrap max-lg:gap-x-4 max-lg:gap-y-1 max-lg:px-2.5 max-lg:py-2 ${bad ? "bg-warning/5" : ""}`}
                >
                  <td role="cell" className="px-2.5 py-1.5 align-top max-lg:basis-full max-lg:p-0">
                    <div className="font-mono [overflow-wrap:anywhere]">{row.model}</div>
                    <div className="text-2xs text-muted-foreground">{row.usedBy.join(", ")}</div>
                  </td>
                  <td role="cell" className="px-2.5 py-1.5 align-top font-mono max-lg:basis-full max-lg:p-0">
                    {editable ? (
                      <ModelField value={modelMap[row.model] ?? ""} onChange={(id) => onMap(row.model, id)} label={`${fieldHead} for ${row.model}`} />
                    ) : (
                      <div className="[overflow-wrap:anywhere]">{row.mapped ?? <span className="text-muted-foreground">not mapped</span>}</div>
                    )}
                    {follow && <FollowLine model={row.model} entry={modelMap[row.model] ?? ""} catalogue={report?.catalogue ?? null} follow={follow} />}
                    <PriceNote provider={provider} id={editable ? (modelMap[row.model] ?? "") : (row.mapped ?? "")} />
                    {row.efforts && row.efforts.length > 0 && (
                      <div className="mt-0.5 font-sans text-2xs text-muted-foreground">Effort: {row.efforts.join(", ")}</div>
                    )}
                  </td>
                  <td role="cell" className={`px-2.5 py-1.5 align-top max-lg:p-0 ${answers}`}>
                    <span className="text-muted-foreground lg:hidden">Served: </span>
                    {report ? yesNo(row.mapped ? row.served : false) : "—"}
                  </td>
                  {autoMode && (
                    <td role="cell" className={`px-2.5 py-1.5 align-top max-lg:p-0 ${answers}`}>
                      <span className="text-muted-foreground lg:hidden">Auto mode: </span>
                      {report ? yesNo(row.autoMode) : "—"}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollRegion>
      )}
    </div>
  );
}

/**
 * A model's field in the Models table (AFK-7675): one line for a short ID,
 * growing as a long one wraps anywhere, so a Bedrock profile or an ARN reads
 * whole at every width. It holds one line: Enter adds none and a paste loses
 * its breaks. Where the browser can't size a field to its content, its height
 * follows its scrollHeight.
 */
function ModelField({ value, onChange, label }: { value: string; onChange: (id: string) => void; label: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [value]);
  return (
    <Textarea
      ref={ref}
      rows={1}
      value={value}
      aria-label={label}
      onChange={(e) => onChange(e.target.value.replace(/[\r\n]+/g, ""))}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.preventDefault();
      }}
      placeholder="not mapped"
      className="min-h-11 resize-none py-1.5 font-mono [overflow-wrap:anywhere] lg:min-h-8 lg:min-w-44 lg:py-1"
    />
  );
}

/** What a Kiro account's alias rows say about following the seat's newest (AFK-7346). */
interface FollowState {
  pins: Record<string, ModelPin>;
  moves: Record<string, ModelMove>;
  /** Aliases a person set following again, not yet saved. */
  following: ReadonlySet<string>;
  /** Whether a row a person typed into will be pinned once saved. */
  pinning: (model: string) => boolean;
  /** How an unsaved row's line ends: "once you save the map", or on Add "once you add the account". */
  pending: string;
  onFollow: (model: string) => void;
}

/**
 * The line under an alias row on a Kiro account (AFK-7346), in the UX
 * manager's words (AFK-7671): what the row follows, what afk moved it from,
 * or who pinned it, each true of the input beside it, an unsaved row read as
 * saving would store it. An ID's row has none, nor an empty one.
 */
function FollowLine({ model, entry, catalogue, follow }: { model: string; entry: string; catalogue: { id: string }[] | null; follow: FollowState }) {
  const family = aliasFamilyWords(model);
  if (!family) return null;
  const line = "mt-0.5 font-sans text-2xs text-muted-foreground";
  if (catalogue && !kiroAliasId(model, catalogue.map((m) => m.id))) return <div className={line}>The seat serves no {family}</div>;
  const follows = `Follows the newest ${family} the seat serves`;
  if (follow.following.has(model)) return <div className={line}>{follows} {follow.pending}</div>;
  if (!entry.trim()) return null;
  const press = (
    <Button variant="link" size="xs" className="h-auto min-h-11 px-0 text-left whitespace-normal lg:min-h-0" aria-label={`Follow the newest for ${model}`} onClick={() => follow.onFollow(model)}>
      Follow the newest
    </Button>
  );
  if (follow.pinning(model)) {
    return (
      <div className={line}>
        Pinned {follow.pending} · {press}
      </div>
    );
  }
  const pin = follow.pins[model];
  if (pin) {
    const by = stopperName(pin.by);
    return (
      <div className={line}>
        {by ? `Pinned by ${by} on ${momentDayWords(pin.at)}` : "Pinned"} · {press}
      </div>
    );
  }
  const moved = follow.moves[model];
  return (
    <>
      <div className={line}>{follows}</div>
      {moved && (
        <div className={line}>
          afk moved this from <span className="font-mono">{moved.from}</span> on {momentDayWords(moved.at)}
        </div>
      )}
    </>
  );
}

/**
 * Why a model's dollars exceed list price (AFK-840): on Bedrock a regional
 * profile of Sonnet 4.5, Haiku 4.5, Opus 4.5 or later costs 10% more than a
 * `global.` one, and afk books its turns at that. Nothing on every other
 * provider, and nothing for an entry at list.
 */
function PriceNote({ provider, id }: { provider: AccountProvider; id: string }) {
  const multiplier = id.trim() ? pricingFor(provider)(id.trim()) : 1;
  if (multiplier === 1) return null;
  return (
    <div className="mt-0.5 font-sans text-2xs text-muted-foreground">
      {multiplier.toFixed(2)}× list price: Bedrock charges 10% more on a regional profile
    </div>
  );
}

/** What Check found, under the table: what fails first, then one line on the whole. */
function CheckSummary({ report, noun, refuser }: { report: CheckReport; noun: string; refuser: string }) {
  const served = report.rows.filter((r) => r.mapped && r.served).length;
  const lines = [...(report.error ? [report.error] : []), ...report.problems];
  return (
    <div className="flex flex-col gap-1">
      {lines.map((line) => (
        <p key={line} className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>{line}</span>
        </p>
      ))}
      <p className="text-2xs text-muted-foreground">
        Checked just now: {refuser} {report.signedIn ? "accepted" : "didn't accept"} the {noun}, {served} of {report.rows.length}{" "}
        models served.
      </p>
    </div>
  );
}
