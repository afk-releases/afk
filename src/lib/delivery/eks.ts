import path from "node:path";
import { accessKeyFrom, writeEksKubeconfig } from "./eks-aws.mjs";
import type { EksReach } from "../domain/releases";
import { readDeliverySecret } from "./secrets";

/**
 * The token plugin, as a release ships it: next.config.ts traces it and the core
 * it imports in, since kubectl runs it by path.
 */
export const EKS_TOKEN_SCRIPT = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "eks-token.mjs");

/** STS's limit on a role session's name. */
const SESSION_NAME_MAX = 64;

/**
 * Write a kubeconfig for an EKS target into `dir` (AFK-2146): the role
 * assumed with the target's delivery secret's IAM key (`aws_access_key_id`
 * and `aws_secret_access_key`), or where it has none, or the target names no
 * credential, on the web identity token AWS_WEB_IDENTITY_TOKEN_FILE names. The
 * kubeconfig's one context is `context`; its user mints a token per call
 * from the session's credentials in `dir`. The caller removes `dir`.
 */
export async function eksKubeconfig(
  spec: { context: string; credential: string | null; eks: EksReach },
  target: string,
  dir: string,
  opts: { fetch?: typeof fetch; now?: Date } = {},
): Promise<string> {
  const secret = spec.credential ? await readDeliverySecret(spec.credential) : {};
  // Its own fields, or one `value` as the Delivery secrets card keeps a
  // paste: create-access-key's JSON as printed, or the console's CSV.
  const pasted = !secret.aws_access_key_id && !secret.aws_secret_access_key && secret.value ? accessKeyFrom(secret.value) : null;
  const id = pasted?.accessKeyId ?? secret.aws_access_key_id?.trim();
  const key = pasted?.secretAccessKey ?? secret.aws_secret_access_key?.trim();
  if (Boolean(id) !== Boolean(key)) throw new Error(`the credential ${spec.credential} holds one of aws_access_key_id and aws_secret_access_key without the other`);
  const tokenFile = process.env.AWS_WEB_IDENTITY_TOKEN_FILE;
  if (!id && !tokenFile) {
    throw new Error(
      spec.credential
        ? `the credential ${spec.credential} holds no access key (aws_access_key_id and aws_secret_access_key, or a pasted create-access-key JSON or CSV), and this afk has no AWS_WEB_IDENTITY_TOKEN_FILE`
        : `${target} names no credential, and this afk has no AWS_WEB_IDENTITY_TOKEN_FILE to assume ${spec.eks.roleArn} with`,
    );
  }
  const file = path.join(/*turbopackIgnore: true*/ dir, "config");
  await writeEksKubeconfig({
    file,
    credsFile: path.join(/*turbopackIgnore: true*/ dir, "eks-session.json"),
    context: spec.context,
    cluster: spec.eks.cluster,
    region: spec.eks.region,
    roleArn: spec.eks.roleArn,
    sessionName: `afk-deliver-${target}`.slice(0, SESSION_NAME_MAX),
    key: id && key ? { accessKeyId: id, secretAccessKey: key } : null,
    webIdentityTokenFile: tokenFile,
    fetch: opts.fetch ?? fetch,
    now: opts.now ?? new Date(),
    tokenScript: EKS_TOKEN_SCRIPT,
  });
  return file;
}
