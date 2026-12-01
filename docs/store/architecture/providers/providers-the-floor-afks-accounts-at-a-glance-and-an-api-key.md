<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Providers: the floor, afk's accounts, at a glance and an API key" (17305d99-11b9-4728-81d7-1012e198fcd7); change it there. -->

# Providers: the floor, afk's accounts, at a glance and an API key

## The floor

**Nothing afk ships may rely on a feature only some providers give.** afk may use such a feature only where afk still works without it. This is decision 2 of the plan, and the rule alone holds it: nothing checks it automatically. Every change is held to it.

The features only some providers give today:
- Artifacts, Remote Control, cloud sessions, Routines and web search;
- fast mode, the Advisor and Channels;
- the usage windows (`rate_limit_event`);
- the system-prompt snapshot.

Artifacts are switched off for every afk session whatever its provider (AFK-850): `sessionSettings` sends `enableArtifact: false`, and sessions draw with `afk:design` instead. The table below is what the CLI offers, not what afk uses.

## How afk's accounts use each provider

What this section held is in three parts in `architecture/providers/providers-the-floor-afks-accounts-at-a-glance-and-an-api-key`, each read whole in one `read_doc`, split along its subsections on 29 Nov 2026 (AFK-11169):

- [Providers: what a spawn on each is given, and scripted accounts](providers-the-floor-afks-accounts-at-a-glance-and-an-api-key/providers-what-a-spawn-on-each-is-given-and-scripted-accounts.md): what a provider is in afk's code (`PROVIDERS`), what a spawn on each Claude provider is given, Agent Platform's env shape, and scripted accounts, which reach no provider.
- [Providers: Kiro accounts](providers-the-floor-afks-accounts-at-a-glance-and-an-api-key/providers-kiro-accounts.md): the key of a Kiro seat, or the sign-in of its holder, the model map and the seat's catalogue, Check, kiro-cli sessions, research and afk's own one-turn calls on it, its month of credits, and its slot at a cell's gateway.
- [Providers: keyless accounts, and what every account is held to](providers-the-floor-afks-accounts-at-a-glance-and-an-api-key/providers-keyless-accounts-and-what-every-account-is-held-to.md): keyless Agent Platform and Bedrock accounts, then what holds every account: a subscription serves only its holder, the first turn's check, the credentials left in the environment, the init guard, refusals, a paid account's throttling and budgets, Check, and Bedrock's residency.

## At a glance

| | Subscription | Anthropic API key | Amazon Bedrock |
|---|---|---|---|
| How the CLI takes the credential | `CLAUDE_CODE_OAUTH_TOKEN`, or the machine's stored claude.ai login | `apiKeyHelper` setting (see *An API key*) | `CLAUDE_CODE_USE_BEDROCK=1` and `AWS_REGION`, with `awsCredentialExport` (IAM) or `AWS_BEARER_TOKEN_BEDROCK` (API key) |
| `apiKeySource` in `init` | `none` | `apiKeyHelper` | `none` |
| `modelUsage[*].provider` | `firstParty` | `firstParty` | `bedrock` |
| `rate_limit_event` | yes, every turn (both windows; the five-hour one was absent 5–7 Nov 2026) | never | never |
| Artifact, ArtifactComments, ArtifactData | yes | yes | no |
| WebSearch | yes | yes | no |
| DesignSync, Monitor, PushNotification, RemoteTrigger | yes | yes | no |
| TaskCreate/Get/List/Update | no | no | yes |
| ListAgents, SendMessage (same machine) | yes | yes | yes |
| Auto mode on afk's job models | yes | yes | only where the model is served: see *Auto mode* |
| Default prompt-cache TTL | 1 hour | 5 minutes | 5 minutes |
| `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` | n/a | writes `ephemeral_1h_input_tokens` | writes `ephemeral_1h_input_tokens` (Sonnet 4.6) |
| `contextWindow` | 1,000,000 (the 5.x models) | 1,000,000 (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.1) | 200,000 (Sonnet 4.6) |
| `costBasis` | `list` | `list` | `list`, with `canonicalModel` mapped from the provider ID (`eu.anthropic.claude-sonnet-4-6` → `claude-sonnet-4-6`) |

The rest of each session's tool list is the same on all three providers.

## An API key

- **`ANTHROPIC_API_KEY` alone is not enough.** The CLI uses it only once the key's last 20 characters are listed under `customApiKeyResponses.approved` in the config dir's `.claude.json`.
  - Unapproved, on a machine with a stored claude.ai login, the session silently runs on that subscription: `apiKeySource: none`, and `rate_limit_event` keeps arriving.
  - Unapproved, on a machine with no login, it fails: `authentication_failed`, "Not logged in · Please run /login".
- **An `apiKeySource: apiKeyHelper` setting needs no approval, and it outranks a stored login.** It's a command that prints the key. AFK-825 settled that afk uses this route.
- `supportedModels()` lists every current model, each with `supportsAutoMode: true`, except Haiku 4.5.
  - `accountInfo()` still reports the machine's stored login, even when the key is in use. Use `apiKeySource` and `modelUsage.provider` to tell which credential served a turn.
- Auto mode runs: a gated Bash command emits `permission_check_status` checking→done, and never reaches `canUseTool`. The classifier ran on the key's account.
- The same-machine messaging works: a second session receives a `SendMessage` it was sent, and `ListAgents` lists every session on the machine, whatever its provider.
- A key-only account carries no Anthropic Admin API rights, so it can't read its own cost.
