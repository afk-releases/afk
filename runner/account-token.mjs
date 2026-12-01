// A keyless Claude account's identity token (AFK-1073), fetched fresh from
// afk for the session this CLI belongs to. afk mints it only for the
// session's spawn account, ten minutes long, so nothing here holds a key or
// a token that outlives the call.
//
// It proves who is asking with the session's own runner token, which it
// reads from the git config file its runner writes (`AFK_GIT_CONFIG`, as
// afk's plugin reads it to ask for a grant), never from argv or the env.
//
//   node account-token.mjs gcp
//     Google's executable-sourced credential (`credential_source.executable`
//     in an `external_account` file): prints the response it expects.
//   node account-token.mjs
//     Prints the bare token.
//
// `accountToken` is also what `aws-session.mjs --web-identity` calls.
// Plain JavaScript beside the runner, run by the runner's own node.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** @param {Record<string, string | undefined>} env */
export async function accountToken(env = process.env) {
  const { AFK_URL, AFK_SESSION_ID, AFK_GIT_CONFIG } = env;
  if (!AFK_URL || !AFK_SESSION_ID || !AFK_GIT_CONFIG) {
    throw new Error("not a session's CLI: AFK_URL, AFK_SESSION_ID and AFK_GIT_CONFIG are needed to ask afk for a token");
  }
  const bearer = /Authorization: Bearer (\S+)/.exec(readFileSync(AFK_GIT_CONFIG, "utf8"))?.[1];
  if (!bearer) throw new Error(`no runner token in ${AFK_GIT_CONFIG}`);
  const res = await fetch(`${AFK_URL.replace(/\/+$/, "")}/api/runner/${encodeURIComponent(AFK_SESSION_ID)}/account-token`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "x-afk-runner-protocol": "1" },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.token !== "string") throw new Error(`afk gave no account token (${res.status}): ${body.error ?? "no reason"}`);
  return { token: body.token, expiresAt: body.expiresAt };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const google = process.argv[2] === "gcp";
  try {
    const { token, expiresAt } = await accountToken();
    process.stdout.write(
      google
        ? JSON.stringify({ version: 1, success: true, token_type: "urn:ietf:params:oauth:token-type:jwt", id_token: token, expiration_time: expiresAt })
        : `${token}\n`,
    );
  } catch (e) {
    if (google) process.stdout.write(JSON.stringify({ version: 1, success: false, code: "afk", message: e.message }));
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
