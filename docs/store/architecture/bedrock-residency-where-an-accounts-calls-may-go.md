<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Bedrock residency: where an account's calls may go" (6e2d37da-a1e4-4d65-bf1b-439dfbcd1925); change it there. -->

# Bedrock residency: where an account's calls may go

A Bedrock account's **Residency** says where its calls may go (AFK-2152, `bedrock-residency.ts`). It is part of how afk uses Bedrock, which [Providers](providers.md) describes. Which Regions serve which model varies by Region and over time, so the mode is enforced rather than assumed.

## The three modes

`providerSettings.residency` on a Bedrock account holds one of:

- **`geography`, the default.** Calls stay within the account Region's geography. An account stored without the field reads as this.
- **`in_region`, the strict mode.** Calls stay in the Region called.
- **`global`, only when someone chooses it.** Calls may go to any Region.

The API takes it in `providerSettings` (`readProviderSettings` refuses any other value), on add and through `PATCH /api/accounts/<id>`. Settings › Model accounts offers it as a Residency select beside a Bedrock account's Region when adding the account. The account's Check dialog carries the same select, where a change is saved and Check runs again.

## What each mode allows

A geography is the set of Regions its AWS cross-Region profile prefix covers, not the Region name's first part. A Region's geography is the narrowest one that holds it:

| Prefix | Geography | Regions |
|---|---|---|
| `us-gov.` | AWS GovCloud (US) | `us-gov-*` |
| `us.` | US | the other `us-*` |
| `eu.` | EU | `eu-*` |
| `ca.` | Canada | `ca-*` |
| `jp.` | Japan | ap-northeast-1, ap-northeast-3 |
| `au.` | Australia | ap-southeast-2, ap-southeast-4 |
| `apac.` | Asia Pacific | every `ap-*` |

So Tokyo's geography is `jp.` and Sydney's `au.`, and an `apac.` profile, which reaches other Asia Pacific Regions, leaves both. Mumbai's geography is `apac.`, which takes in Tokyo's and Sydney's Regions too. A Region no profile covers (São Paulo, the Middle East) has only itself.

Judged by its ID's prefix:
- **A bare ID** (`anthropic.…`) stays in the Region called, so it passes every mode.
- **A geographic profile** passes Geography only where it is the account Region's own geography (`eu.` from eu-west-2, not `us.`), and never passes In-Region.
- **`global.`** passes only Global.
- **An application inference profile's ARN** passes only Global, since only a call can read its reach.
- **A prefix afk doesn't know** fails closed, until it is added to the table.

## Check

Check (`askProvider` in `account-check.ts`) reads each mapped ID's inference profile with `GetInferenceProfile` (`profileDestinations` in `bedrock-access.ts`), and takes the destination Regions from its model ARNs. A bare ID has no profile, and Bedrock's 400 or 404 for it reads as the Region called. Where Bedrock doesn't say (a refusal, or a 400 or 404 for a prefixed ID), the ID is judged by its prefix, as a spawn judges it. A row outside the mode is shaded, and its problem reads "<ID> reaches <Regions>, outside this account's residency (<mode in words>), so <jobs> won't start." Check's own test turn runs on a served model within the residency where there is one. The calls need `bedrock:GetInferenceProfile`, which a key allowed `bedrock:Get*` has.

## The spawn guard

`mapModel` (`account-token.ts`) refuses, before any call, where a model would leave the account's residency. It judges by prefix, with no network call, and covers every ID the CLI may call: the model asked for, as the provider names it, and each alias pin the launch carries (`aliasPins`). The CLI calls the haiku pin for background work, and a subagent may name any alias, so on an account with one alias pinned outside its residency, every session is refused until the map or the mode changes. The error names the account, the model and the mode: "<account> (Amazon Bedrock) maps <model> (<ID>), which reaches <reach>, outside its residency (<mode in words>). Map it to a profile within it, or change the account's Residency in Settings › Model accounts." A spawn's pick passes the account over with that reason, so a session whose whole pool is refused ends with it. Classifier calls and research go through `mapModel` too, so they are held to it as well.

## Measured

On a rehearsal tier of AFK-2152's branch (30 Oct 2026), a Do whose Bedrock account pinned Sonnet to `global.anthropic.claude-sonnet-4-6` under Geography ended at spawn, with no call to AWS, saying so.

On the integration tier (30 Oct 2026, at f5ac81ab), on its keyless account in the probe project (eu-north-1, Geography):
- Check refused a `global.anthropic.claude-sonnet-4-6` mapping, as reaching "any Region".
- It passed `eu.anthropic.claude-sonnet-4-6`.
- A Do asking for the `global.` mapping ended at spawn with the residency reason.

Its role didn't answer `GetInferenceProfile`, so Check judged by prefix there. A credential allowed `bedrock:Get*` names the profile's own Regions instead.
