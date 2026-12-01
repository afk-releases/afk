<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0082 afk issues keyless Claude accounts' identity tokens, and their clouds trust it by subject" (73df02d9-cd0a-4d13-8c51-391ba7ffd988); change it there. -->

# 0082 afk issues keyless Claude accounts' identity tokens, and their clouds trust it by subject

**Status:** accepted, AFK-1073 (epic AFK-837, Plan: afk on any provider). Settled at grilling with AFK-825 on 17 Oct 2026. How each provider takes it is in [Providers](../architecture/providers.md).

## Context

Paid Claude accounts signed in with long-lived cloud keys: IAM keys for Bedrock, a service-account key for Agent Platform. Clouds increasingly forbid those. A new Google Cloud organisation enforces `iam.disableServiceAccountKeyCreation`, and the user's own AWS organisation denies Bedrock API keys. Both clouds can instead trust an OIDC issuer: Google through Workload Identity Federation, AWS through `AssumeRoleWithWebIdentity`. An issuer afk holds itself works wherever a session runs, so it doesn't bind an account to a cell.

## Decision

1. **afk's server is the issuer, with one RS256 key per instance.** The real board's key is one of afk's own secrets in OpenBao (`afk/issuer/signing`). Any other instance's key is a mode-600 file in its own home (`<home>/issuer/signing.pem`). `AFK_ISSUER` names the issuer URL: on a hub the chart sets it to `https://<hostnames.issuer>` (`deploy/hub/chart`), and elsewhere it is set by hand. Until AFK-2282, `install-launchd.sh` read it from `<home>/issuer-url` for a Mac's board, and `tier.sh` the same way for the Mac's integration tier. An instance without it mints nothing.
   - OpenBao's own identity tokens were passed over. OpenBao has one issuer per namespace, so the board and the integration tier, which share the M5's OpenBao, would have had one `iss`, and the tier's tokens could have satisfied the board's trust. They would also have needed the user's `bao.py configure --generate-root` and an entity per account.
   - The server already holds every account's credential in memory. One signing key per instance is no new exposure, and it replaces the cloud keys.
2. **A token names the account, not the session.** Its claims are `sub: account:<account id>`, the audience its cloud's trust names, and a ten-minute life. On Agent Platform the audience is the Workload Identity provider's full name. On AWS it is `sts.amazonaws.com`.
3. **A cloud's trust must name the subject.** Every account afk serves shares one issuer, and on AWS one audience. So a trust that doesn't pin `sub` takes every account's tokens: one client's role would accept another client's sessions. Check shows each keyless account its issuer and subject. A disposable tier-only role may take `account:*`, bounded by a date (afk's ops manager, 17 Oct).
4. **A session's CLI fetches each token from afk.** It calls `POST /api/runner/<id>/account-token` with its own runner token, read from its git config file (`AFK_GIT_CONFIG`), never from argv or the environment. afk mints only for the session's spawn account (AFK-1133), never its client's current one. So no token outlives the call it was minted for, and a session that runs for hours never holds a stale one. A call that belongs to no session (a classifier, Check) is handed one minted on the spot, in a file.
   - **Agent Platform** gets an `external_account` credential file whose source is an executable, `runner/account-token.mjs gcp`, with `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES=1`.
   - **Bedrock's** `awsCredentialExport` runs `runner/aws-session.mjs --web-identity`, which calls STS `AssumeRoleWithWebIdentity`.
5. **The issuer documents are published as static copies.** AWS fetches the discovery document and JWKS publicly at every call, and offers no upload. So the hub's door answers them on a hostname of their own (`issuer.<hub>`, chart values `issuer.documents`, Envoy directResponse, no backend). Each instance's documents sit under a path that is its issuer URL. Google takes the JWKS uploaded to the provider instead, so it needs nothing public.
6. **A keyless account's secret is `{ keyless: "true" }`.** Its trust (a role ARN, or a Workload Identity provider and an optional service account) is in its provider settings, which are not secret.

## Consequences

- An account's keys rotate only by replacing the instance's key and republishing its JWKS. Nothing rotates them automatically, and the JWKS holds one key.
- A board restored on the hub keeps its key, which is in OpenBao's snapshot, so its trust holds across the cutover provided its issuer URL stays the same.
- A pod's CLI reaches the token route through its cell agent's runner forwarder. That path is unproved.
- The gateway (ADR 0072) doesn't sign for a keyless account: `claudeRoute` returns null, and the pod signs in itself.
- Draft Check on a keyless account says to add it first, because the trust names a subject the account only has once it is added.
