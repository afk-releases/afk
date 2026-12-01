<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Providers: Amazon Bedrock" (6cbbb82e-9b35-44e3-81b9-ad1597cde73d); change it there. -->

# Providers: Amazon Bedrock

## Amazon Bedrock

### Credentials

Two routes reach the CLI. Both outrank a stored claude.ai login, and the provider is decided by `CLAUDE_CODE_USE_BEDROCK`.

- **IAM credentials through `awsCredentialExport`.** It's a command whose stdout is STS-shaped JSON.
  - The CLI requires a non-empty `SessionToken`. Long-term access keys are refused ("did not return valid AWS STS output structure"), and the session then retries for minutes.
  - So the command mints a session itself: STS `GetSessionToken`, signed with the long-term keys (`scripts/sts-session.mjs`).
  - A product's own `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_PROFILE` in the env do not affect it.
- **A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`.** It works where the AWS organization allows `bedrock:CallWithBearerToken`.
  - **An AWS "project" account** (made by AWS's new sign-up, in an organization AWS manages) admits bearer tokens only in the project's own Region, eu-north-1 for the probe's account. AWS's regional SCP denies them everywhere else with 403.
  - An organization can deny bearer tokens outright, so an account must be able to carry IAM credentials instead.
- **In a cell, the pod holds neither.** The session gets `CLAUDE_CODE_USE_BEDROCK`, `AWS_REGION` and `CLAUDE_CODE_SKIP_BEDROCK_AUTH`, and sends its requests unsigned through the cell's gateway. The gateway signs them on the inspected `bedrock-runtime.<region>` host with the account's key from OpenBao ([ADR 0072](../../adr/0072/the-decision.md), decision 10). AFK-1078 proved this on the AKS fixture hub on 26 Oct 2026, with an IAM key on Sonnet 4.6. A cell session needs no auto mode since AFK-1008, so any model the account serves will do.
- **No key at all:** [Bedrock through IAM Roles Anywhere](../bedrock-through-iam-roles-anywhere.md) (AFK-2634).

### Models

- **Each Claude model needs its agreement accepted in the account before Bedrock serves it.**
  - `GetFoundationModelAvailability` reports `agreementAvailability` per model. While it reads `NOT_AVAILABLE`, InvokeModel answers 403 "*model* is not available for this account". Authorisation, entitlement and Region all reading `AVAILABLE` don't change that.
  - **An agreement isn't sufficient.** In the probe's account, the agreements for Opus 5.5, Sonnet 5 and 5.5, Haiku 5.5 and Fable 5.1 read `AVAILABLE` from 13 Oct 2026 19:39 UTC. InvokeModel still answered 403 "not available for this account" for all five, on SigV4 and API key alike, 47 minutes later and again five hours later (14 Oct 00:28 UTC). The account serves Opus 4.5 and 4.6, Sonnet 4.5 and 4.6, and Haiku 4.5.
  - *14 Oct 2026, 01:30–02:10 UTC (AFK-841):* the same keys were still refused for Haiku 5.5, Opus 5.5, Sonnet 5 and Fable 5.1, with every agreement reading `AVAILABLE`. The refusal also holds on the `global.` profile in eu-west-2 and on the `us.` and `global.` profiles in us-east-1, so it isn't specific to a Region or a profile.
  - *26 Oct 2026 (AFK-1067):* still refused in both accounts afk holds. In the probe project, on its keyless role in eu-north-1 (the project's own Region) on the `eu.` profiles, Sonnet 5.5 and Haiku 5.5 answer the same, so the project's Region policy isn't the cause. In `devsquad-afk-bedrock`, a plain account in Dev Squad's own organisation with advanced features on, its IAM key in eu-west-2 is refused Opus 5.5, Sonnet 5.5, Sonnet 5, Haiku 5.5 (`eu.`) and Fable 5.1 (`global.`), each with its agreement accepted, and served Sonnet 4.6 and Haiku 4.5. So neither an AWS project's limits nor Marketplace access explains it: it is AWS's account-level access to the 5.x models.
  - **What gates it, from public reports read on 26 Oct 2026.** AWS holds back the Claude models from Opus 4.7 on per account, out of sight of `GetFoundationModelAvailability`, which reads all four fields `AVAILABLE` throughout. AFK-3057's survey (27 Oct, table below) bears it out in `devsquad-afk-bedrock`. With every non-Legacy agreement accepted, all nine models from Opus 4.7 on are refused alike on InvokeModel, on bedrock-runtime's Messages API and on Mantle, on every endpoint kind in eu-west-2 and us-east-1. Opus 4.6 and 4.5 are served once their agreements are accepted. On Mantle the gate also holds Haiku 4.5.
    - AWS's Bedrock User Guide says so in general terms, without naming models, thresholds or timescales. [Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html): "Some models require additional account-level access. Completing model activation requirements, such as AWS Marketplace subscription and provider prerequisites, doesn't grant this additional access. Access is determined separately for each AWS account", so accounts in one organisation can differ, and the route it names is AWS Sales. [Quotas](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas.html): an account's quotas "might be updated depending on regional factors, account age, usage history, payment history, fraudulent usage", and so "might be lower than the default values". [Runtime quotas](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-runtime.html): increases go first "to customers who generate traffic that consumes their existing quota allocation", which a quota of 0 can't.
    - AWS Support's replies, quoted in [anthropics/claude-code#51183](https://github.com/anthropics/claude-code/issues/51183) and on [re:Post](https://repost.aws/questions/QU_-WCZSBLQyyYo2VBbkwrqA), say access "may depend on regional factors, payment history, and fraudulent usage", decline to grant it, and say it changes "automatically as time passes". Others were told their account was "relatively new and the overall usage is limited".
    - AWS's [Fable 5 launch post](https://aws.amazon.com/blogs/aws/anthropic-claude-fable-5-on-aws-mythos-class-capabilities-with-built-in-safeguards-now-available/) says access "is gradually expanding for all AWS accounts... depending on your Bedrock usage". An AWS account executive answered one Sales form after 32 days ([gradienterp#14](https://github.com/systemaccounting/gradienterp/issues/14)): the Claude 5 models roll out "based on account history and spend", or on request, through a questionnaire and an internal approval.
    - [One write-up](https://bitcreed.us/notes/aws-bedrock-accessdeniedexception-claude-zero-quota) found the mechanism: a per-model quota applied at 0 against a published default in the millions. Requests to raise it were turned down, one for not using 90% of the existing quota. On 27 Oct in eu-west-2 and us-east-1, `devsquad-afk-bedrock`'s token quotas read 0 for exactly its nine held models (AFK-3067).
    - It isn't a Region or a profile: the same refusal is reported from us-east-1, us-west-2, four EU Regions and ap-southeast-2, on bare, geo and global IDs, and in the console's playground. It doesn't depend on the API either: Anthropic's staff answered in [#49238](https://github.com/anthropics/claude-code/issues/49238) that it is AWS's access, not the endpoint.
    - No public report has a Sales request or a support case lifting it. Accounts got access over time with no request, or not at all.
    - **Anthropic's own guide disagrees in part** (read 27 Oct 2026). [Claude in Amazon Bedrock (Opus 4.7 and later)](https://platform.claude.com/docs/en/build-with-claude/claude-in-amazon-bedrock), which covers the Messages API at `bedrock-mantle.<region>.api.aws/anthropic/v1/messages`, says Fable 5.1, Fable 5, Opus 4.8, Sonnet 5, Opus 4.7 and Haiku 4.5 "are open to all Amazon Bedrock customers". Opus 5.5, Opus 5, Sonnet 5.5 and Haiku 5.5 have per-model criteria. The InvokeModel and Converse APIs are its legacy page, *Opus 4.6 and earlier*. On 27 Oct, in `devsquad-afk-bedrock`, Mantle refused every model the guide calls open as well: Fable 5, Opus 4.7, Opus 4.8 and Sonnet 5 with the same gate, and Haiku 4.5 too, which bedrock-runtime serves. Fable 5.1 isn't on Mantle in either Region (table below). So "open to all" doesn't hold for this account on any API.
  - **afk's job models (Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.1) and the classifier's Sonnet 5 are unproved on Bedrock.** So auto mode with the classifier is unproved there too.
  - What the CLI showed of them anyway: the catalogue under `eu.*` pins lists each with `supportsAutoMode: true`, and the refusal arrives as `authentication_failed`.
- **Bedrock's "Mantle" endpoint** (`bedrock-mantle.<region>.api.aws`, `CLAUDE_CODE_USE_MANTLE`) refused the probe project even for Haiku 4.5, whose agreement exists (13 Oct). In `devsquad-afk-bedrock` it offers no Claude model in eu-west-2 and gates all seven it offers in us-east-1, Haiku 4.5 included (27 Oct, table below). It serves nothing that bedrock-runtime doesn't, so afk doesn't use it.
- **Inference profiles:**
  - eu-west-2 has `eu.*` profiles for Opus 5.5, Sonnet 5.5, Haiku 5.5, Sonnet 5, Opus 5 and Opus 4.6–4.8. Since 30 Sep 2026 it also serves Opus 5.5 and Sonnet 5 in-region, on their bare model IDs ([AWS](https://aws.amazon.com/about-aws/whats-new/2026/09/claude-region-expansion-lhr/)).
  - Fable 5 and 5.1 are only `global.*` there, so a Fable session's data can leave the EU. Under the default Residency, Geography, a `global.` mapping is refused ([Bedrock residency](../bedrock-residency-where-an-accounts-calls-may-go.md)).
  - us-east-1 has `us.*` profiles for every current model.
  - The profile IDs drop the `-v1:0` suffix from Opus 4.7 on.
- **The model map is load-bearing.** Unpinned, the CLI's aliases on Bedrock resolve to older models: `haiku` is `eu.anthropic.claude-haiku-4-5-20251001-v1:0`.
  - With `ANTHROPIC_DEFAULT_OPUS_MODEL`, `_SONNET_MODEL` and `_HAIKU_MODEL` pinned to profile IDs, `supportedModels()` lists them.
  - It also offers `eu.anthropic.claude-fable-5-1`, a profile eu-west-2 doesn't have.
- **To survey an account:** `scripts/bedrock-survey.py` (AFK-3067), in CloudShell; `bedrock-accept-agreements.py` accepts terms.

#### What `devsquad-afk-bedrock` serves, 27 Oct 2026

AFK-3057 made one call of one output token per cell, 11:13–11:16 UTC. It used IAM user `afk-bedrock-probe` with SigV4, after AFK-3065 accepted every agreement but the Legacy models'. `GetFoundationModelAvailability` then read `AVAILABLE` for all four fields on every model the Region lists, except Opus 4.1 and Sonnet 4.5. **S** served · G refused with its agreement accepted (the gate) · A refused for a missing agreement · – not offered · IAM refused by IAM (none). The three APIs:
- InvokeModel: `bedrock-runtime …/model/{id}/invoke`.
- Messages on bedrock-runtime: `bedrock-runtime …/anthropic/v1/messages`, signed as `bedrock`.
- Mantle: `bedrock-mantle.{region}.api.aws/anthropic/v1/messages`, signed as `bedrock-mantle`.

**eu-west-2**

| Model | InvokeModel global | eu. | bare | runtime Messages global | eu. | bare | Mantle global | eu. | bare |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.1 | G | – | – | G | – | – | – | – | – |
| Fable 5 | G | – | – | G | – | – | – | – | – |
| Opus 5.5 | G | G | G | G | G | G | – | – | – |
| Opus 5 | G | G | – | G | G | – | – | – | – |
| Opus 4.8 | G | G | – | G | G | – | – | – | – |
| Opus 4.7 | G | G | – | G | G | – | – | – | – |
| Opus 4.6 | **S** | **S** | **S** | **S** | **S** | **S** | – | – | – |
| Opus 4.5 | **S** | **S** | – | – | – | – | – | – | – |
| Opus 4.1 | – | – | – | – | – | – | – | – | – |
| Sonnet 5.5 | G | G | – | G | G | – | – | – | – |
| Sonnet 5 | G | G | G | G | G | G | – | – | – |
| Sonnet 4.6 | **S** | **S** | **S** | **S** | **S** | **S** | – | – | – |
| Sonnet 4.5 | A | A | – | – | – | – | – | – | – |
| Sonnet 4 | – | – | – | – | – | – | – | – | – |
| Haiku 5.5 | G | G | – | G | G | – | – | – | – |
| Haiku 4.5 | **S** | **S** | – | **S** | **S** | – | – | – | – |

**us-east-1**

| Model | InvokeModel global | us. | bare | runtime Messages global | us. | bare | Mantle global | us. | bare |
|---|---|---|---|---|---|---|---|---|---|
| Fable 5.1 | G | G | – | G | G | – | – | – | – |
| Fable 5 | G | G | – | G | G | – | – | – | G |
| Opus 5.5 | G | G | – | G | G | – | – | – | G |
| Opus 5 | G | G | – | G | G | – | – | – | G |
| Opus 4.8 | G | G | – | G | G | – | – | – | G |
| Opus 4.7 | G | G | – | G | G | – | – | – | G |
| Opus 4.6 | **S** | **S** | – | – | – | – | – | – | – |
| Opus 4.5 | **S** | **S** | – | – | – | – | – | – | – |
| Opus 4.1 | – | A | – | – | – | – | – | – | – |
| Sonnet 5.5 | G | G | – | G | G | – | – | – | – |
| Sonnet 5 | G | G | – | G | G | – | – | – | G |
| Sonnet 4.6 | **S** | **S** | – | **S** | **S** | – | – | – | – |
| Sonnet 4.5 | A | A | – | – | – | – | – | – | – |
| Sonnet 4 | – | – | – | – | – | – | – | – | – |
| Haiku 5.5 | G | G | – | G | G | – | – | – | – |
| Haiku 4.5 | **S** | **S** | – | **S** | **S** | – | – | – | G |

- **What it shows.** The account is served Opus 4.6, Opus 4.5, Sonnet 4.6 and Haiku 4.5, and nothing from Opus 4.7 on. The gate refuses every model from Opus 4.7 on, Fable 5 included, the same way on all three APIs and on every endpoint kind either Region offers. No API or endpoint serves a model another refuses. Mantle is the narrowest: in us-east-1 it gates even Haiku 4.5, which bedrock-runtime serves.
- **How a cell reads "not offered".**
  - A profile the Region doesn't list.
  - A bare ID whose model the Region lists without `ON_DEMAND`: Bedrock answers "on-demand throughput isn't supported" there. For a gated model it gives the gate's 403 first, so those cells read the listing, not the reply.
  - A model the API refuses as "doesn't exist or doesn't support this API": the runtime Messages API refused Opus 4.5 in both Regions and Opus 4.6 in us-east-1, though it serves Opus 4.6 in eu-west-2.
- **Mantle** takes only a model's short ID (`anthropic.claude-haiku-4-5`, no date or `-v1:0`), and only in-region. `global.` and `us.` IDs answer 404 "does not exist", as AWS's *Endpoints* page says, with no cross-Region inference on `bedrock-mantle`. Its model list (`GET /v1/models`, signed as `bedrock-mantle`) names no Claude model in eu-west-2. In us-east-1 it names seven, Fable 5, Opus 5.5, 5, 4.8 and 4.7, Sonnet 5 and Haiku 4.5, and all seven are gated. IAM authorises a Mantle call as `bedrock-mantle:CreateInference` on `project/default`.
- **Legacy:** Opus 4.1 (us-east-1 only, Legacy since 8 Jul) and Sonnet 4.5 (since 8 Oct) are in AWS's Legacy lifecycle state. On a profile the Region lists, a call for either answers 403 "not authorized to perform the required AWS Marketplace actions", because Bedrock tries to subscribe the caller on the first call, so those cells read A. No agreement was accepted for either, since [AWS's lifecycle page](https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle-legacy.html) says "New customers can't use Legacy models". Whether an agreement would get either served here is untested, and the page's rule isn't borne out everywhere: the probe project, a new AWS sign-up that month, was served Sonnet 4.5 on 13–14 Oct (*An agreement isn't sufficient*, above). Sonnet 4 is end-of-life: listed in neither Region, and 404 "reached the end of its life".
- **An agreement takes minutes to reach inference.** AFK-3065 accepted the agreements at about 11:12 UTC. Until about 11:15, Opus 4.6 and 4.5 still drew the Marketplace refusal on some calls and were served on others, and from 11:15 they were served on every call. Earlier, before any agreement existed, a few calls for them were served and later ones refused. Re-run straight after an acceptance before reading a refusal.
- **Fable 5 and 5.1** also need the account's data retention mode set to `aws_review`, according to AWS's model cards (read 27 Oct). AWS then keeps their traffic up to 30 days, and a person at AWS may review what its classifier flags. The account's mode was not changed. A refusal for the mode isn't the gate's 403: AWS's [Data retention](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html) guide gives a `ValidationException` on bedrock-runtime, and `status: "unavailable"` with a `status_reason` naming the mode on Mantle's model list. So the gate is what refuses Fable today, and the mode decides it only once the gate lifts. The mode is set per Region, and the control plane's `GET /data-retention` reads it. Setting it is a data decision of Laurence's, put to him by AFK-2986 once Fable's refusal changes.
- About 60 served calls across the runs, at about 8 input tokens and 1 output token each: well under a cent.

### Auto mode

Auto mode on Bedrock is limited to Sonnet 5+, Opus 4.7+, Haiku 5.5 and Fable, and the classifier itself runs on Sonnet 5.

**A session asked for `permissionMode: "auto"` on a model without it runs in `default` instead, and says so only in `init`.** For example, on Sonnet 4.6 `init` reports `permissionMode: default`. No classifier check runs, and every gated call, a `date > file` included, goes to `canUseTool`. On afk, that is a card for every routine call.

### In a cell: bypass mode (AFK-1067)

AFK-1067 ran the probe as a cell session runs (`PROBE_BYPASS=1`: `permissionMode: bypassPermissions` with `allowDangerouslySkipPermissions`) on 26 Oct 2026, CLI 2.1.296, in `devsquad-afk-bedrock` with an IAM key through `awsCredentialExport`, eu-west-2, the 1-hour cache TTL on. About $0.27 by the CLI's count.
- **Bypass runs on a model without auto mode.** On Sonnet 4.6 and Haiku 4.5, `init` reports `bypassPermissions`, the turn succeeds, and `modelUsage[*].provider` reads `bedrock`. So a cell session runs on whatever model the account serves, and Bedrock is offered for them.
- **The cache:** the first turn writes 27,330 `ephemeral_1h_input_tokens`; a second session with the same prefix a minute later reads all 27,330, and a resume 6 minutes 41 seconds later, past the 5-minute default, reads 54,660 cached tokens.
- **Messaging:** two Haiku 4.5 sessions in bypass mode, one finding the other with ListAgents and sending it a nonce, which it received.
- **The tools** in `init` are the same as in `default`: no WebSearch, Artifact, DesignSync, Monitor, PushNotification or RemoteTrigger; `TaskCreate`/`Get`/`List`/`Update`, ListAgents and SendMessage present.
- The SDK warns that `canUseTool` is never consulted in bypass mode; a deny must be a hook, as afk's deny list is (AFK-1008).

### Cache, cost and messaging

- **The cache:** under `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`, Sonnet 4.6 writes `ephemeral_1h_input_tokens`. A resume 11 minutes later reads it (26,191 tokens read). The default is 5 minutes. A second session with the same prefix inside 5 minutes reads the first one's cache.
- **Cost:** `costBasis` is `list` for the `eu.*` profile IDs, priced at the canonical model.
- **Messaging:** ListAgents and SendMessage work between two Bedrock sessions on one machine.
