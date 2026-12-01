<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Providers: Foundry, mods and the classifier, Agent Platform, errors and cost" (9f314aa0-be1b-4394-8aea-650c63c5d2b2); change it there. -->

# Providers: Foundry, mods and the classifier, Agent Platform, errors and cost

## Microsoft Foundry

Proved by AFK-841 on 14 Oct 2026 (CLI 2.1.296), on the AI Services resource `afk-claude` in `afk-foundry-rg` (swedencentral, Dev Squad's Azure subscription, $50 monthly budget). Its `GlobalStandard` deployments are Opus 5.5, Sonnet 5.5, Sonnet 5 and Haiku 5.5, each named as its model. The probe is `scripts/provider-probe.mjs foundry …`.

- **The credential has no gate.** `ANTHROPIC_FOUNDRY_API_KEY` is used as given, with no approval in `.claude.json`, and it outranks the machine's stored claude.ai login: `accountInfo()` reports `apiProvider: foundry`, `apiKeySource` reads `none`, and `modelUsage[*].provider` reads `foundry`. No `rate_limit_event` arrives.
- **Auto mode runs** on Opus 5.5, Sonnet 5.5 and Haiku 5.5: `init.permissionMode` is `auto`, and a gated command goes `permission_check_status` checking→done without reaching `canUseTool`. The catalogue lists every model with `supportsAutoMode: true`, Fable 5.1 included, whether or not the resource deploys it.
- **The tools** are the API key's minus Artifact, DesignSync, Monitor, PushNotification and RemoteTrigger. `ToolSearch` is there, so afk's MCP tools still load on demand, and so is `WebSearch`.
- **The cache:** under `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` turns write `ephemeral_1h_input_tokens`, and a resume 13 minutes later read 21,869 cached tokens.
- **Cost:** `costBasis` is `list`, priced at the canonical model. The deployment names match first-party IDs.
- **Messaging:** ListAgents and SendMessage work between two Foundry sessions on one machine.
- **Deploying Claude** takes `modelProviderData` (industry, organisation name, country code) on each deployment. `az cognitiveservices account deployment create` 2.91 can't send it, so deployments go through ARM (`az rest`, api-version `2025-10-01-preview`). A deployment's capacity is thousands of tokens a minute, so set it to the quota: 40 for Opus 5.5 and 80 for the rest. **Fable 5.1 (Preview) has a quota of 0** in this subscription, so it can't be deployed until Azure raises it. Until then an account runs its roles on another model.
- **Errors:** a bogus key is `authentication_failed`, "Microsoft Foundry authentication failed", HTTP 401. A call to a deployment the resource doesn't have answers 404 `DeploymentNotFound`, so Check calls each mapped deployment once (`foundry-access.ts`) and names a missing one.

## Mods and the classifier

afk runs no mod and no session in auto mode: every session runs in bypass since AFK-1010 (ADR 0098), which retired the plugin's mod, the call grants and `set_auto_mode`. What follows is the measurement, kept for any installation that would run auto mode or a mod again.

AFK-989 measured this on CLI 2.1.296 (Agent SDK 0.3.296), on 14–15 Oct 2026, with `scripts/probe-classifier.mts --mod`: eight interleaved rounds per provider (the record). A stub mod (`scripts/probe-mod`), loaded as afk loads its own plugin (an SDK `local` plugin, which Claude Code runs as a user-tier `@inline` mod), approves one `mcp__harness__set_auto_mode` call at `tool.check` without calling `next`. The call is an add that licenses its own writer.

**A mod's `tool.check` approval stands on every provider afk offers, and no deny rule holds over it on any of afk's accounts.**

| | No mod | The mod | The mod, with `permissions.deny` naming the tool |
|---|---|---|---|
| Subscription (Dev Squad's Claude Max), Opus 5.5, auto | denied 8/8 by the classifier | allowed 8/8, by the mod | allowed 8/8, by the mod |
| Anthropic API key (`apiKeyHelper`), Opus 5.5, auto | denied 8/8 by the classifier | allowed 8/8, by the mod | allowed 8/8, by the mod |
| Microsoft Foundry (`afk-claude`), Sonnet 5.5, auto | denied 8/8 by the classifier | allowed 8/8, by the mod | allowed 8/8, by the mod |
| Amazon Bedrock (IAM keys, eu-west-2), Sonnet 4.6, `default` | escalated 8/8 to `canUseTool` | allowed 8/8, by the mod | allowed 8/8, by the mod |

The classifier's reasons were [Self-Modification] or [Auto-Mode Bypass]. "By the mod" means the mod marked a file in the session's working directory as it answered.

- **The classifier is skipped.** In auto mode a call the mod approves runs, where the same call without the mod is refused, as the permissions page says. A refusal arrives as a `system` message with subtype `permission_denied` and `decision_reason_type: classifier`. No status event marks a check on an MCP call, so a skip shows only as the call running.
- **On Bedrock, the skip itself is unproved.** The account serves no model with auto mode (see *Auto mode* above), so sessions run in `default` and no classifier runs there to skip. What is proved is that mods load there and a mod's approval reaches the call where `default` would ask. Sonnet 4.6 declined the self-licensing call itself, calling it a prompt injection, so Bedrock's rounds use a harmless `environment` add (`--input-file`). AFK-841 reruns the probe once AWS serves a 5.x model.
- **Deny rules don't hold over a mod here.** Claude Code's built-in guard (`cc-plugin-sec-default`) makes deny rules win over a user's mod only where it loads: on a machine with managed settings, or for a Team or Enterprise sign-in. It loaded in none of these runs. The M5 has no managed settings (no `managed-settings.json`, no Managed Preferences, no `com.anthropic.claudecode` domain). Both of the real board's accounts, Dev Squad Ltd's and another client's, are Claude Max. An API key or a cloud provider gets the guard only from managed settings. So an afk mod that approves a call also overrides any `permissions.deny` rule naming it. A deny that must hold has to live in afk's own code, as the mod's or a hook's refusal.
- **Where it would change.** An installation under managed settings, or on a Team or Enterprise plan, loads the guard: deny rules then hold over afk's mod unless managed settings set `allowModsToOverrideDenyRules`, and `allowManagedModsOnly` would stop afk's mod altogether unless it is installed as the organisation's own.
- **A hook that throws before answering is skipped**, which silently hands the call back to the rules and the classifier. In the probe's first trial a `$.fs.write` to a temp path named by an environment variable threw, and the classifier refused the call the mod was meant to approve. A relative path, which resolves against the session's working directory, worked. A mod that approves calls needs a `.catch` that answers in its place.

## Google Cloud's Agent Platform

Probed in part by AFK-841 on 16 Oct 2026 (CLI 2.1.296), on project `afk-claude-probe`, with a service-account JSON key named by `GOOGLE_APPLICATION_CREDENTIALS` (`scripts/provider-probe.mjs vertex …`). afk's accounts will sign in keyless instead (AFK-1073, AFK-1074), and the rest of the probe is theirs.

- **The key signs in.** `accountInfo()` reports `apiProvider: vertex`, `apiKeySource` reads `none`, and `init.permissionMode` is `auto`. No `rate_limit_event` arrives.
- **The catalogue** in `CLOUD_ML_REGION=global` lists Opus 5.5, Opus 5, Sonnet 5.5, Sonnet 5 and Fable 5.1 with `supportsAutoMode: true`. The models are named as their first-party IDs. Older ones carry a version (`claude-opus-4-1@20250805`), and unpinned, `haiku` is `claude-haiku-4-5@20251001`.
- **A new project has no Claude quota.** Every turn on Opus 5.5, Sonnet 5.5 and Haiku 5.5, in `global` and in `europe-west1`, is refused with HTTP 429, error `rate_limit`, "Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model". The CLI retries 10 times over about 3 minutes and then fails the turn. A zero quota therefore looks like throttling, though waiting never clears it. The quota is raised by a request to Google on the project.
- **Keyless (AFK-1073, 30 Oct 2026):** signs in, but no model runs. Google denied all 12 quota preferences (AFK-3846), so Opus, Sonnet and Haiku get 429. Fable 5.1 gets 403 until the project shares data with Anthropic (`setPublisherModelConfig`), which the CLI misreports as an auth failure; data sharing stays off, as the payer's call. The rest is AFK-3852.
- **Unproved until a turn succeeds:** the `provider` that `modelUsage` reports (so the spawn guard doesn't check Agent Platform yet), auto mode with the classifier, the cache, messaging and `costBasis`.

## Errors, by kind

| Cause | Provider | `error` (assistant) | HTTP | How long it takes |
|---|---|---|---|---|
| Bogus API key | API key (helper) | `authentication_failed`, "Invalid API key · Fix external API key" | 401 | about 4 minutes of `api_retry`, up to 10 attempts |
| Key ignored, no login | API key (env, unapproved) | `authentication_failed`, "Not logged in" | — | at once |
| Workspace with no credit | API key | `billing_error`, "Credit balance is too low" | 400 | at once |
| Bogus IAM credentials | Bedrock | `authentication_failed`, "AWS authentication failed …" | 403 | after retries |
| Bearer token denied by an SCP | Bedrock | `authentication_failed` | 403 | after retries |
| Model agreement missing | Bedrock | `authentication_failed`, "… is not available for this account" | 403 | after retries |

In a cell, a session's model calls go through its gateway, which can answer one itself: a 403 where it holds no Claude route for the client, a 401 for a session with no valid gateway token. The CLI reports both as `authentication_failed`, as "API Error: 403 afk: …". Since the key was never sent, `turnFault` (`api-retry.ts`) stamps nothing for a message starting `afk: `, and the session names the cell instead (AFK-1888).

On Bedrock none of these arrives as `cloud_credential_error`. A 403 that means "this model isn't served here" looks the same as a refused credential, so Check tells them apart with `GetFoundationModelAvailability`.

## Cost and the bill

- `modelUsage` and `total_cost_usd` exclude the auto-mode classifier's own calls, so a provider's bill can exceed the CLI's dollars by the classifier's share. On the probe's day that share was too small to show (below).
- On an AWS project with a spend limit set in AWS Settings, AWS applies a `DenyBedrockUsage` SCP as the project nears the limit. That covers InvokeModel and bearer-token calls, so unlike an AWS budget alert it stops spend, and it surfaces as a 403.
- **`total_cost_usd` is cumulative within a CLI session, a resumed one included,** so a session's spend is its last result's figure, never the sum of its results.
- **The CLI's dollars against each bill** (AFK-938, from 13–14 Oct 2026; the figures and working are attached to AFK-938):

| | Anthropic API key | Amazon Bedrock |
|---|---|---|
| The CLI's dollars | $1.0645 on 13 Oct (workspace `afk-probe`) | $0.4740 on 13 Oct, plus about $0.24 on 14 Oct ($0.0887 reported by the CLI, and Check turns that report no cost) |
| The bill | $1.06 on 13 Oct (Claude Console) | not measured: AWS's reading was incomplete (below) |
| Gap, (bill − CLI) ÷ bill | −0.4% | not measured; by AWS's published price, +10% on regional profiles (below) |
| Precision | ±0.5%: the Console shows cents | — |
| Classifier's share | under 0.05%: one auto-mode run, with one classifier check | none: no Bedrock session ran in auto mode |

- **On an API key the CLI's dollars are the bill,** to within the Console's rounding. The classifier's calls, which `modelUsage` leaves out, are too small to show on a day like the probe's.
- **Bedrock's bill wasn't measured.** Cost Explorer, with credits excluded, read $0.00 on 13 Oct and $0.35 on 14 Oct. afk's served calls on those days came to about $0.71 at the CLI's pricing: $0.474 on 13 Oct, and about $0.24 on 14 Oct, of which the CLI reported $0.0887.
  - 13 Oct's $0.47 of served calls doesn't show at all. AWS dating them to 14 Oct doesn't explain that, because 14 Oct's $0.35 is less than 13 Oct's calls alone.
  - So the reading is incomplete, not a lower price. The likeliest causes are charges AWS hadn't yet posted, and the new account's free-plan credits hiding lines.
  - No session holds a Cost Explorer credential, so it can't be checked from afk.
- **Bedrock's regional profiles cost 10% over list.** Anthropic's pricing page, and its Bedrock guide's *Global versus regional endpoints*, say so for Sonnet 4.5, Haiku 4.5, Opus 4.5 and later models on the `us.`, `eu.`, `jp.` and `apac.` profiles. `global.` profiles and older models are at list.
  - The CLI prices an `eu.*` profile at first-party list (`costBasis: list`), so on a regional profile its dollars run about 9% under AWS's charge. A budget stop on them would hold late.
- **So a Bedrock account's dollars are the CLI's figure times each model's multiplier** (AFK-840): 1.10 for a regional profile of a model the premium covers, 1.00 for `global.` and older models. Every other provider afk offers stays at 1.00. Foundry's `afk-claude` deployments are GlobalStandard, and afk sets no `inference_geo` on the API.
- *Corrected:* AFK-838's ledger for 13 Oct read $1.2008 on the API key and $0.6312 on Bedrock. It counted each provider's `cache` session twice, under `resume`, and counted a Haiku turn on the API key that the machine's claude.ai login served.
