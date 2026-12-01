// kubectl's exec plugin for an EKS cluster (AFK-2146), as the kubeconfigs
// src/lib/delivery/eks-aws.mjs writes name it: prints an ExecCredential holding a fresh
// EKS token, minted on every call, so a run past a token's 15 minutes goes
// on. The session's credentials are read from the mode-0600 file named in
// AFK_EKS_CREDENTIALS, never from argv or the environment itself.
//   AFK_EKS_CREDENTIALS=<creds.json> node eks-token.mjs <cluster> <region>
import { readFileSync } from "node:fs";
import { CREDENTIALS_ENV, eksToken, execCredential } from "../src/lib/delivery/eks-aws.mjs";

const [cluster, region] = process.argv.slice(2);
const file = process.env[CREDENTIALS_ENV];
try {
  if (!cluster || !region || !file) throw new Error(`usage: ${CREDENTIALS_ENV}=<creds.json> node eks-token.mjs <cluster> <region>`);
  const creds = JSON.parse(readFileSync(file, "utf8"));
  if (creds.expiration && Date.parse(creds.expiration) <= Date.now()) throw new Error(`the EKS session in ${file} expired at ${creds.expiration}: write the kubeconfig again`);
  process.stdout.write(`${JSON.stringify(execCredential(eksToken({ cluster, region, creds })))}\n`);
} catch (e) {
  process.stderr.write(`eks-token: ${e.message}\n`);
  process.exit(1);
}
