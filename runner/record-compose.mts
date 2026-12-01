// A record pod's `compose` container (AFK-3519): see src/lib/record-compose.ts.
import { composeEnvOf, composeInPod, composePath } from "../src/lib/record-compose.ts";

const env = composeEnvOf(process.env);
process.env.PATH = composePath(env.tools, process.env.PATH);
composeInPod(env).then(
  (r) => {
    console.log("kind" in r ? `the recording came to ${r.kind}` : r.error);
  },
  (e: Error) => {
    console.error(`the recording couldn't be composed: ${e.message}`);
    process.exit(1);
  },
);
