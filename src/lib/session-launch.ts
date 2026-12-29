import { afkOrigin } from "./afk-url";
import { accountHelperDir, accountLaunch, type AccountSettings, SCRIPTED_SCRIPTS, withoutProviderEnv } from "./account-token";
import { CLI_HOST_ENV } from "./guardrails/cli-launch";
import { sessionGitEnv } from "./commit-identity";
import { type Account, isScriptedProvider } from "./domain/clients";
import { kubeGuardEnv } from "./kube-guard";
import { afkOwnReady } from "./openbao";
import { sessionSecretsDir } from "./session-secrets";
import { scratchEnv } from "./session-scratch";
import { recentShellEnv } from "./shell-env";
import { simEnv } from "./sim-sockets";

/*
 * What a CLI process is spawned with, apart from its options: its
 * environment and its account's settings. Its own module (AFK-1112) because
 * the model catalogue's probe spawns one too, and needs none of
 * `session-manager.ts` to do it.
 */

/**
 * The environment a session's CLI is spawned with: the one your login shell
 * produces, from shell-env.ts — not a copy of the server's.
 *
 * This was a copy minus a denylist of the server's own operational variables
 * (TASK-14), extended reactively three times and still leaking: HARNESS_DB,
 * NODE_ENV, PORT, HOSTNAME, __NEXT_PRIVATE_*, NEXT_DEPLOYMENT_ID were named
 * and TURBOPACK was not, which cost a client's Do a session (AFK-24, AFK-25). None
 * of them are named now, because none of them are ever present: a shell that
 * starts from nothing cannot hand on what the server was carrying. PATH stops
 * being launchd's eight-entry stub too, so a session can finally see the
 * tools you have installed.
 *
 * Three variables are added rather than removed, `CLI_HOST_ENV`, as a pod's
 * launch adds them too. `CLAUDE_CODE_FIZZY_GROVE` has the CLI word an
 * `interrupt`'s cancel as nobody refusing, and `CLAUDE_CODE_FORK_SUBAGENT`
 * keeps fork subagents off (AFK-15171). `CLAUDE_CODE_ENTRYPOINT`
 * tells the CLI what kind of host launched it, and afk says VS Code. It was adopted
 * for TODO-122 and AFK-39, when at the SDK's default `sdk-ts` there was no
 * Artifact tool and `Skill(design)` was refused (verified 2026-08-28 against
 * CLI 2.1.241). Neither reason stands now: sessions draw with `afk:design`
 * and have no Artifact tool at all (AFK-850, `sessionSettings` says how), and
 * `/design` is the user's command on every host. It is kept because the host's kind still
 * steers more than artifacts in that CLI, among them how a session counts
 * as interactive and which models it is offered, and every check the bumps
 * since made (AFK-194, AFK-386, AFK-822: usage windows, the model
 * catalogue, auto mode, peers messaging each other) was made at
 * `claude-vscode`. Dropping it is a change of its own to verify. It is a
 * spoof all the same, so treat it as unsupported and re-verify after a bump.
 *
 * Two more are added for a narrower reason (AFK-320). `AFK_URL` is this
 * afk's own origin and `AFK_SESSION_ID` is the session about to be spawned,
 * so that a script the session runs from Bash can report back to the platform
 * that started it and have its work attributed. `npm run eval` is the one
 * that does: `claude plugin eval` spawns CLI processes of its own, whose
 * spend reaches no session's `total_cost_usd`, and the harness MCP server is
 * in-process, so a script cannot call a tool. Both are absent when the origin
 * is unknown — every test, and any process that is not the Next server — and
 * absent is the case the wrapper's "nothing was recorded, and why" line is
 * for. See `afk-url.ts` for why publishing one variable is not the leak
 * `shell-env.ts` exists to prevent.
 *
 * And the account's provider variables (AFK-428, AFK-839), so no spawn
 * reads the Keychain login: every process runs on the account of the client
 * it serves. For a subscription that is its token, as
 * `CLAUDE_CODE_OAUTH_TOKEN`; for the others, `accountLaunch` says. Read here,
 * at every spawn, and thrown naming the account when it cannot be —
 * `readAccountSecret` says why there is no fallback. The login shell's own
 * provider variables are dropped first (`withoutProviderEnv`). AFK-421
 * checked that a token session keeps the `rate_limit_event` usage windows. It
 * loses claude.ai connectors, which nothing here uses.
 *
 * And the credentials its job was given on its product (AFK-438), each a
 * variable naming a file, already checked by `sessionCredentialEnv`. They
 * sit over the login shell's, so a Do handed `KUBECONFIG` never sees the
 * one the shell exports; a variable no credential names for this job is
 * the shell's, as before. Under afk's own, which no credential may name.
 *
 * And, where no credential names `KUBECONFIG`, one that lists afk's guard
 * before the shell's kubeconfig (AFK-1084, `kube-guard.ts`), so a `kubectl`
 * or `helm` that names no context reaches no cluster, least of all the hub.
 *
 * And its git identity (AFK-1042, `commit-identity.ts`): afk, named with its
 * ref, as author and committer, over whatever `~/.gitconfig` says, so an
 * agent's commit never names a person.
 *
 * And, on a scripted account (AFK-1369), `AFK_SCRIPTED_SCRIPTS`: the file
 * its seed keys scripts in by prompt (AFK-1859, `SCRIPTED_SCRIPTS`).
 *
 * And `AFK_SCRATCH`, its own scratch directory (AFK-2132,
 * `session-scratch.ts`), made here, which its briefing tells it to clone
 * into and the scratch sweep deletes once it cannot come back.
 */
export async function sessionEnv(
  account: Account,
  sessionId?: string,
  credentials: Record<string, string> = {},
): Promise<Record<string, string | undefined>> {
  return (await sessionLaunch(account, sessionId, credentials)).env;
}

/**
 * `sessionEnv`, with the settings that name its account's credential helper
 * (AFK-839): `apiKeyHelper` for an API key, `awsCredentialExport` for
 * Bedrock's IAM keys. Their files go in the session's own secrets directory,
 * or for a spawn with no session (the catalogue probe, a release's probe) in
 * afk's own. The login shell's provider variables are dropped first, so only
 * the account decides which provider and which credential a session runs on.
 */
export async function sessionLaunch(
  account: Account,
  sessionId?: string,
  credentials: Record<string, string> = {},
): Promise<{ env: Record<string, string | undefined>; settings: AccountSettings }> {
  const origin = afkOrigin();
  // On the real board the token is one of afk's own secrets in OpenBao
  // (AFK-643): while OpenBao is sealed, a spawn waits for it a while and
  // then fails saying so, rather than failing on a token it cannot see.
  await afkOwnReady();
  // Before the shell probe: a missing credential should not cost 3.2s to report.
  const launch = sessionId ? await accountLaunch(account, sessionSecretsDir(sessionId), { session: true }) : await accountLaunch(account, accountHelperDir(account));
  const shell = withoutProviderEnv(await recentShellEnv());
  return {
    env: {
      ...shell,
      ...(await kubeGuardEnv(shell, credentials)),
      ...credentials,
      ...CLI_HOST_ENV,
      ...launch.env,
      ...(isScriptedProvider(account.provider) ? { AFK_SCRIPTED_SCRIPTS: SCRIPTED_SCRIPTS } : {}),
      ...(origin ? { AFK_URL: origin } : {}),
      ...(sessionId ? { AFK_SESSION_ID: sessionId, ...simEnv(sessionId), ...scratchEnv(sessionId), ...(await sessionGitEnv(sessionId)) } : {}),
    },
    settings: launch.settings,
  };
}