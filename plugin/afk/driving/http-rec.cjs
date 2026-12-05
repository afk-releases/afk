/*
 * afk's recording proxy, for a journey with an http surface (AFK-1865). afk
 * starts it inside the journey's slow run, in the check's own container,
 * before the product's command, and points the run at it with the standard
 * proxy variables, so the product's test and code import nothing of afk's:
 *
 *   node http-rec.cjs <out.jsonl>
 *
 * - **The proxy**, on port 47100 unless `AFK_RECORD_PROXY_PORT` names
 *   another, forwards each plain-HTTP request it is sent and records it with
 *   its response: an absolute URL, or a request inside a CONNECT, as Node's
 *   own proxy support sends even http://. A CONNECT that opens with a TLS
 *   handshake is HTTPS, tunnelled and never decrypted: it is recorded as the
 *   host and the bytes each way.
 * - **The receiver**, on port 47101 unless `AFK_RECORD_RECEIVER_PORT` names
 *   another, catches the webhooks the product sends: it answers every
 *   request 204 and records it.
 *
 * Each exchange is one JSON line appended to `<out.jsonl>` as it ends, with
 * its bodies as text, each cut at 64 KiB. afk reads the file as untrusted
 * once the run has gone, drops credential headers and redacts what is left
 * before it keeps anything (`http-record.ts`). On start it prints its clock
 * behind a marker afk strips from a terminal's recording, so its times can
 * be set against the terminal's, then writes `<out.jsonl>.ready`, holding
 * the ports it bound as JSON (`{"proxy":47100,"receiver":47101}`). Port 0
 * takes whatever the OS assigns, as afk's own test does (AFK-7307), so it
 * never meets a port another socket in the same pod already holds.
 *
 * Where the run was already given a proxy, as a fenced cell's check is its
 * gateway (AFK-3699), afk's script hands it over as `AFK_UPSTREAM_PROXY`,
 * with the run's own `NO_PROXY` as `AFK_UPSTREAM_NO_PROXY`: what the run
 * sends goes on through that proxy, and only what it named direct goes
 * straight. The upstream's credentials go to it alone and are never logged.
 */
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");

/** A port from the environment, or its default where none is named. */
function portFrom(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`[afk] ${name} isn't a port: ${raw}`);
    process.exit(2);
  }
  return n;
}
const PROXY_PORT = portFrom("AFK_RECORD_PROXY_PORT", 47100);
/** The receiver's port as bound, which differs from the one asked for where that was 0. */
let receiverPort = portFrom("AFK_RECORD_RECEIVER_PORT", 47101);
const BODY_MAX = 64 * 1024;

/*
 * Its own agent, so its forwarding never goes back through the proxy
 * variables the run was given (Node 24 honours them with NODE_USE_ENV_PROXY).
 */
const agent = new http.Agent({ keepAlive: false });
/** The proxy the run was given before afk's, where it had one (AFK-3699): plain http:// only. */
const UPSTREAM = (() => {
  const raw = process.env.AFK_UPSTREAM_PROXY;
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    console.error("[afk] the run's own proxy isn't a URL, so afk's recording proxy goes straight");
    return null;
  }
  if (u.protocol !== "http:") {
    console.error(`[afk] the run's own proxy is ${u.protocol}//, which afk's recording proxy can't go through, so it goes straight`);
    return null;
  }
  const auth = u.username ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}` : null;
  return { host: u.hostname, port: Number(u.port) || 80, auth };
})();
/** What the run named to go straight past its own proxy, as NO_PROXY says it. */
const DIRECT = (process.env.AFK_UPSTREAM_NO_PROXY ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase().replace(/^\*?\./, ".").replace(/:\d+$/, ""))
  .filter(Boolean);

/** Whether a host is reached through the run's own proxy rather than straight. */
function viaUpstream(hostname) {
  if (!UPSTREAM) return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return !DIRECT.some((d) => d === "*" || d === h || (d.startsWith(".") ? h.endsWith(d) || h === d.slice(1) : h.endsWith(`.${d}`)));
}

/** The names the receiver answers to, so a webhook sent through the proxy is caught rather than forwarded to itself. */
const RECEIVER_HOSTS = new Set(["127.0.0.1", "localhost", "afk-webhooks"]);

const out = process.argv[2];
if (!out) {
  console.error("usage: http-rec.cjs <out.jsonl>");
  process.exit(2);
}

/*
 * Each exchange is numbered as it starts. Where the run has a terminal, the
 * number goes into it behind a marker afk strips, so the exchange falls
 * exactly between the commands it ran among, whatever the clocks say.
 */
let seq = 0;
function begin() {
  const n = ++seq;
  if (process.stdout.isTTY) process.stdout.write(`\u001b]697;afk-http;${n}\u0007`);
  return n;
}

function write(entry) {
  fs.appendFileSync(out, `${JSON.stringify(entry)}\n`);
}

/** A body's first BODY_MAX bytes as text, and its whole size. */
function collect(stream, done) {
  const parts = [];
  let size = 0;
  stream.on("data", (d) => {
    if (size < BODY_MAX) parts.push(d.subarray(0, BODY_MAX - size));
    size += d.length;
  });
  stream.on("end", () => done(Buffer.concat(parts), size));
  stream.on("error", () => done(Buffer.concat(parts), size));
}

/** Whether a body reads as text; a binary one is kept as its size alone. */
function asText(buf, type) {
  if (buf.length === 0) return "";
  if (type && /^(image|audio|video|font)\/|octet-stream|zip|protobuf/i.test(type)) return null;
  const text = buf.toString("utf8");
  return text.includes("�") ? null : text;
}

function headerList(raw) {
  const list = [];
  for (let i = 0; i + 1 < raw.length; i += 2) list.push({ name: raw[i], value: raw[i + 1] });
  return list;
}

/** Whether a URL is the receiver's own, reached through the proxy rather than straight. */
function toReceiver(url) {
  return url.port === String(receiverPort) && RECEIVER_HOSTS.has(url.hostname);
}

/** Forward one plain-HTTP request to `target`, recording it with its response. */
function forward(req, res, target) {
  const started = Date.now();
  const n = begin();
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const request = { method: req.method, url: target.href, httpVersion: req.httpVersion, headers: headerList(req.rawHeaders), body: asText(body.subarray(0, BODY_MAX), req.headers["content-type"]), bodySize: body.length };
    const via = viaUpstream(target.hostname);
    const upstream = http.request(
      via
        ? { host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: target.href, headers: { ...headers, host: target.host, ...(UPSTREAM.auth ? { "proxy-authorization": UPSTREAM.auth } : {}) }, agent }
        : { host: target.hostname, port: target.port || 80, method: req.method, path: `${target.pathname}${target.search}`, headers, agent },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.statusMessage, up.rawHeaders);
        // An answer that breaks off upstream breaks the client's too (AFK-10629): pipe alone would leave it open.
        up.once("close", () => {
          if (!up.complete) res.destroy();
        });
        up.pipe(res);
        collect(up, (respBody, respSize) => {
          write({
            kind: "request",
            seq: n,
            started,
            ms: Date.now() - started,
            request,
            response: { status: up.statusCode, statusText: up.statusMessage ?? "", headers: headerList(up.rawHeaders), body: asText(respBody, up.headers["content-type"]), bodySize: respSize },
          });
        });
      },
    );
    upstream.on("error", (e) => {
      // Past its headers the client can only hear a break, never words that would read as the answer's body.
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { "content-type": "text/plain" }).end(`afk's recording proxy couldn't reach ${target.host}: ${e.message}\n`);
      write({ kind: "request", seq: n, started, ms: Date.now() - started, request, response: null, error: e.message });
    });
    upstream.end(body);
  });
}

const proxy = http.createServer((req, res) => {
  let target;
  try {
    target = new URL(req.url);
  } catch {
    res.writeHead(400, { "content-type": "text/plain" }).end("afk's recording proxy forwards only absolute http:// URLs\n");
    return;
  }
  if (target.protocol !== "http:") {
    res.writeHead(400, { "content-type": "text/plain" }).end("afk's recording proxy forwards only http://; https goes by CONNECT\n");
    return;
  }
  if (toReceiver(target)) {
    req.url = `${target.pathname}${target.search}`;
    receive(req, res);
    return;
  }
  forward(req, res, target);
});

/*
 * Plain HTTP that arrives inside a CONNECT: Node's own proxy support
 * (NODE_USE_ENV_PROXY) tunnels every request, http:// ones included. Each
 * tunnel's socket carries the host it was opened to, and its requests are
 * read and forwarded there as any other.
 */
const inner = http.createServer((req, res) => {
  const target = new URL(`http://${req.socket.afkTarget}${req.url}`);
  if (toReceiver(target)) receive(req, res);
  else forward(req, res, target);
});

/** The first byte of a TLS handshake, which a tunnel carries unread. */
const TLS_HANDSHAKE = 0x16;

proxy.on("connect", (req, socket, head) => {
  const host = String(req.url);
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const first = (data) => {
    if (data[0] !== TLS_HANDSHAKE) {
      // Plain HTTP: read it, as the proxy reads a request sent to it.
      socket.pause();
      socket.unshift(data);
      socket.afkTarget = host;
      inner.emit("connection", socket);
      socket.resume();
      return;
    }
    tunnel(host, socket, data);
  };
  if (head.length) first(head);
  else socket.once("data", first);
});

/** HTTPS, passed through unread: recorded as its host and the bytes each way. */
function tunnel(host, socket, head) {
  const started = Date.now();
  const n = begin();
  const [name, port] = host.split(":");
  let sent = head.length;
  let received = 0;
  socket.pause();
  const join = () => {
    upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.resume();
  };
  const via = viaUpstream(name);
  const upstream = via ? net.connect(UPSTREAM.port, UPSTREAM.host) : net.connect(Number(port) || 443, name, join);
  // Through the run's own proxy, the tunnel is opened by a CONNECT of afk's, and joined once it says 200.
  if (via) {
    upstream.once("connect", () => upstream.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n${UPSTREAM.auth ? `Proxy-Authorization: ${UPSTREAM.auth}\r\n` : ""}\r\n`));
    let said = Buffer.alloc(0);
    const answer = (d) => {
      said = Buffer.concat([said, d]);
      const at = said.indexOf("\r\n\r\n");
      if (at < 0) {
        if (said.length > 16384) end("the run's own proxy sent no answer to the tunnel");
        else upstream.once("data", answer);
        return;
      }
      const status = said.subarray(0, said.indexOf("\r\n")).toString("latin1");
      if (!/^HTTP\/1\.[01] 2\d\d/.test(status)) return end(`the run's own proxy refused the tunnel: ${status.slice(0, 200)}`);
      const rest = said.subarray(at + 4);
      if (rest.length) socket.write(rest);
      received += rest.length;
      upstream.on("data", (d) => (received += d.length));
      join();
    };
    upstream.once("data", answer);
  }
  socket.on("data", (d) => (sent += d.length));
  if (!via) upstream.on("data", (d) => (received += d.length));
  let ended = false;
  const end = (error) => {
    if (ended) return;
    ended = true;
    write({ kind: "tunnel", seq: n, started, ms: Date.now() - started, host, sent, received, ...(error ? { error } : {}) });
    socket.destroy();
    upstream.destroy();
  };
  upstream.on("error", (e) => end(e.message));
  socket.on("error", () => end());
  upstream.on("close", () => end());
  socket.on("close", () => end());
}

function receive(req, res) {
  const started = Date.now();
  const n = begin();
  collect(req, (body, size) => {
    res.writeHead(204).end();
    write({
      kind: "webhook",
      seq: n,
      started,
      ms: Date.now() - started,
      request: { method: req.method, url: `http://${req.headers.host ?? "afk-webhooks"}${req.url}`, httpVersion: req.httpVersion, headers: headerList(req.rawHeaders), body: asText(body, req.headers["content-type"]), bodySize: size },
      response: { status: 204, statusText: "No Content", headers: [], body: "", bodySize: 0 },
    });
  });
}

const receiver = http.createServer(receive);

let listening = 0;
const ready = () => {
  if (++listening < 2) return;
  receiverPort = receiver.address().port;
  process.stdout.write(`\u001b]697;afk-clock;${Date.now()}\u0007`);
  // Written whole and renamed into place, so whoever waits on it never reads it half-written.
  fs.writeFileSync(`${out}.ready.tmp`, JSON.stringify({ proxy: proxy.address().port, receiver: receiverPort }));
  fs.renameSync(`${out}.ready.tmp`, `${out}.ready`);
};
proxy.listen(PROXY_PORT, "0.0.0.0", ready);
receiver.listen(receiverPort, "0.0.0.0", ready);
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
