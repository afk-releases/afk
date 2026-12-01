// A kubeconfig for a session's own kubectl on an EKS cluster (AFK-2146), the
// same kind a helm target's delivery writes: assumes the role with an IAM
// key, reads the cluster's endpoint and CA, and writes the kubeconfig and,
// beside it, the mode-0600 <out-file>.creds.json its token plugin reads. The
// role's session lasts an hour: run it again after that.
//   node scripts/eks-kubeconfig.mjs <out-file> <context> <cluster> <region> <role-arn> --key-file <file|->
//
// The key comes from a file, the one a session's credential variable names,
// or `-` for stdin: never a command line or an environment variable, which
// another process on the machine could read. The file holds `aws iam
// create-access-key`'s JSON as printed, JSON with aws_access_key_id and
// aws_secret_access_key, or the CSV AWS's console downloads for a new key.
import { readFileSync } from "node:fs";
import path from "node:path";
import { accessKeyFrom, CLUSTER, REGION, ROLE_ARN, writeEksKubeconfig } from "../src/lib/delivery/eks-aws.mjs";

const argv = process.argv.slice(2);
const at = argv.indexOf("--key-file");
const keyFile = at >= 0 ? argv[at + 1] : null;
const [out, context, cluster, region, roleArn] = at >= 0 ? argv.filter((_, i) => i !== at && i !== at + 1) : argv;
try {
  if (!out || !context || !cluster || !region || !roleArn || !keyFile) {
    throw new Error("usage: node scripts/eks-kubeconfig.mjs <out-file> <context> <cluster> <region> <role-arn> --key-file <file|->");
  }
  if (!CLUSTER.test(cluster)) throw new Error(`${cluster} isn't an EKS cluster's name`);
  if (!REGION.test(region)) throw new Error(`${region} isn't an AWS region`);
  if (!ROLE_ARN.test(roleArn)) throw new Error(`${roleArn} isn't an IAM role's ARN`);
  const key = accessKeyFrom(readFileSync(keyFile === "-" ? 0 : keyFile, "utf8"));
  if (!key) throw new Error("the key file holds no access key: create-access-key's JSON as printed, JSON with aws_access_key_id and aws_secret_access_key, or AWS's access key CSV");
  const file = path.resolve(out);
  const { endpoint, expiration } = await writeEksKubeconfig({
    file,
    credsFile: `${file}.creds.json`,
    context,
    cluster,
    region,
    roleArn,
    sessionName: "afk-kubectl",
    key,
  });
  process.stdout.write(`${file}: context ${context} on ${endpoint}, until ${expiration}\n`);
} catch (e) {
  process.stderr.write(`eks-kubeconfig: ${e.message}\n`);
  process.exit(1);
}
