// The child kiro-fence-crash.test.ts runs, with tsx (AFK-10268): a sign-in fence, a Kiro stand-in that answers slowly, and a
// kiro-cli stand-in that hangs up mid-answer before the call's fence closes, round after round. A fence that destroys
// a CONNECT socket under a live TLS socket kills this process with SIGSEGV; one that doesn't exits 0, or 3 where a
// tunnel the fence closed is left open. The mode is how kiro-cli's stand-in hangs up: destroy, end, or not at all; or,
// as a SIGTERMed kiro-cli does (AFK-10700), reset, with the fence closing at once or once the relay has written into
// the reset (reset-late).
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { caCertificate, leafCertificate } from "./kiro-fence-ca";
import { fenceHosts, openKiroFence } from "./kiro-fence";

const rounds = Number(process.argv[2] ?? 200);
const mode = process.argv[3] ?? "destroy";
const [host] = fenceHosts("eu-central-1");

const ca = generateKeyPairSync("ec", { namedCurve: "P-256" });
const leafKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const caCert = caCertificate(ca.privateKey, ca.publicKey, [host], Date.now(), 3_600_000);
const leaf = leafCertificate({ key: ca.privateKey, publicKey: ca.publicKey, name: caCert.name }, leafKey.publicKey, host, Date.now(), 3_600_000);
const chunk = Buffer.alloc(64 * 1024, "k");

// Kiro's stand-in: an answer of many chunks, written as fast as the tunnel takes them.
const kiro = createHttpsServer({ cert: leaf, key: leafKey.privateKey.export({ type: "pkcs8", format: "pem" }) }, (_req, res) => {
  res.writeHead(200, { "content-type": "application/octet-stream" });
  let left = 200;
  const more = () => {
    while (left-- > 0) if (!res.write(chunk)) return void res.once("drain", more);
    res.end();
  };
  res.on("error", () => {});
  more();
});
await new Promise<void>((r) => kiro.listen(0, "127.0.0.1", () => r()));
const kiroPort = (kiro.address() as AddressInfo).port;

for (let i = 0; i < rounds; i++) {
  const fence = await openKiroFence("eu-central-1", () => connect(kiroPort, "127.0.0.1"), undefined, { token: "fixture-token", profileArn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FIXTURE", roots: [caCert.pem] });
  const proxy = new URL(fence.url);
  const bundle = readFileSync(fence.certFile!, "utf8");
  await new Promise<void>((done) => {
    const raw: Socket = connect(Number(proxy.port), proxy.hostname, () => raw.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));
    raw.on("error", () => {});
    raw.once("data", () => {
      const t = tlsConnect({ socket: raw, servername: host, ca: bundle, ALPNProtocols: ["http/1.1"] }, () => {
        t.write(`GET /answer HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      });
      t.on("error", () => {});
      // Hang up once the answer is on its way, and close the call's fence straight after, as one-turn.ts does.
      t.once("data", () => {
        if (mode === "destroy") raw.destroy();
        else if (mode === "end") raw.end();
        else if (mode.startsWith("reset")) raw.resetAndDestroy();
        // A fence that closed has hung up its side of every tunnel too.
        const shut = () => {
          if (raw.destroyed) return done();
          const late = setTimeout(() => process.exit(3), 5_000);
          raw.once("close", () => (clearTimeout(late), done()));
        };
        const close = () => void fence.close().then(shut, shut);
        if (mode === "reset-late") setTimeout(close, 20);
        else close();
      });
    });
  });
}
kiro.closeAllConnections();
kiro.close();
process.exit(0);
