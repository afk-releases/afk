/**
 * A test identity provider (AFK-1036): what proves a hub's sign-in on a tier,
 * where no real provider signs anyone in. It keeps an RSA key under a
 * directory of its own, publishes the public half as a JWKS, and mints ID
 * tokens for fixture people, so a request can play a hub's front door
 * (`x-afk-door: people`, `x-afk-id-token: <token>`) to a server started with
 * `AFK_HUB=1` and this issuer's `AFK_OIDC_*`.
 *
 *   npx tsx scripts/test-issuer.mts serve <dir> <port>
 *     Serves the JWKS at http://127.0.0.1:<port>/jwks, and prints the
 *     AFK_OIDC_* a server needs to trust it.
 *   npx tsx scripts/test-issuer.mts mint <dir> <port> <subject> <name> [email] [groups-json] [verified]
 *     Prints an ID token for that person, an hour long. `verified` adds
 *     `email_verified: true`, the claim that alone binds a Guest named
 *     before their first sign-in (AFK-14304); without it the token has none.
 *
 * The issuer is `http://127.0.0.1:<port>`, the audience `afk-test`. Nothing
 * here is a secret of anyone's: the key is the test's own, and a server trusts
 * it only where it is told to.
 */
import { createPrivateKey, generateKeyPairSync, sign, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const [cmd, dir, port, ...rest] = process.argv.slice(2);
if (!cmd || !dir || !port) {
  console.error("usage: test-issuer.mts serve <dir> <port> | mint <dir> <port> <subject> <name> [email] [groups-json] [verified]");
  process.exit(2);
}

const issuer = `http://127.0.0.1:${port}`;
const AUDIENCE = "afk-test";
const KID = "test-1";

function key() {
  const file = path.join(dir, "key.pem");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  }
  return createPrivateKey(readFileSync(file));
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

if (cmd === "serve") {
  const jwk = { ...createPublicKey(key()).export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };
  createServer((req, res) => {
    if (req.url === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404).end();
  }).listen(Number(port), "127.0.0.1", () => {
    console.log(`AFK_OIDC_ISSUER=${issuer} AFK_OIDC_CLIENT_ID=${AUDIENCE} AFK_OIDC_JWKS_URI=${issuer}/jwks`);
  });
} else if (cmd === "mint") {
  const [subject, name, email, groups, verified] = rest;
  if (!subject || !name) {
    console.error("mint needs a subject and a name");
    process.exit(2);
  }
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: issuer,
    aud: AUDIENCE,
    sub: subject,
    name,
    ...(email ? { email } : {}),
    ...(email && verified === "verified" ? { email_verified: true } : {}),
    ...(groups ? { groups: JSON.parse(groups) as unknown } : {}),
    iat: now,
    nbf: now - 5,
    exp: now + 3600,
  };
  const head = b64({ alg: "RS256", kid: KID, typ: "JWT" });
  const body = b64(claims);
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), key()).toString("base64url");
  console.log(`${head}.${body}.${sig}`);
} else {
  console.error(`no command ${cmd}`);
  process.exit(2);
}
