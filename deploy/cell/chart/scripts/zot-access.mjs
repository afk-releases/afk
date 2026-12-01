// Zot's live config and htpasswd (AFK-6259), from the chart's base config,
// the builder's htpasswd line and the agent's `zot-readers` Secret: each
// client's reader, its bcrypt hash and its products. Every product gets an
// entry of its own, `products/<slug>/**`, cloned from the base's
// `products/**` with a read for its client's reader added, since Zot takes
// the most specific entry alone. A reader's password never reaches this pod:
// only its hash does. Zot reloads both files when they change, so each is
// written aside and renamed into place.
//
// `node zot-access.mjs once` writes them and exits, as the init container
// does; with no argument it writes them again whenever what it reads changes.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const BASE = "/etc/zot/base/config.json";
const BUILDER = "/etc/zot/builder/htpasswd";
const READERS = "/etc/zot/readers";
const LIVE = "/etc/zot/live";

const USER = /^client-[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HASH = /^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/;

function read(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function render(base, builder, readersJson, readersHtpasswd) {
  const config = JSON.parse(base);
  const repos = config.http.accessControl.repositories;
  const products = repos["products/**"];
  let readers = [];
  try {
    readers = JSON.parse(readersJson ?? "[]");
  } catch {
    readers = [];
  }
  const hashes = new Map();
  for (const line of (readersHtpasswd ?? "").split("\n")) {
    const at = line.indexOf(":");
    const user = line.slice(0, at);
    const hash = line.slice(at + 1).trim();
    if (at > 0 && USER.test(user) && HASH.test(hash)) hashes.set(user, hash);
  }
  const users = [];
  for (const r of Array.isArray(readers) ? readers : []) {
    if (!r || !USER.test(r.user) || !hashes.has(r.user) || !Array.isArray(r.products)) continue;
    users.push(r.user);
    for (const slug of r.products) {
      if (typeof slug !== "string" || !SLUG.test(slug)) continue;
      const key = `products/${slug}/**`;
      const entry = repos[key] ?? structuredClone(products);
      entry.policies = [...entry.policies, { users: [r.user], actions: ["read"] }];
      repos[key] = entry;
    }
  }
  const lines = [String(builder ?? "").trim(), ...[...new Set(users)].map((u) => `${u}:${hashes.get(u)}`)].filter(Boolean);
  return { config: `${JSON.stringify(config, null, 2)}\n`, htpasswd: `${lines.join("\n")}\n` };
}

const written = { config: null, htpasswd: null };

function put(name, body) {
  if (written[name] === body) return;
  writeFileSync(`${LIVE}/.${name}`, body, { mode: 0o600 });
  renameSync(`${LIVE}/.${name}`, `${LIVE}/${name === "config" ? "config.json" : "htpasswd"}`);
  written[name] = body;
}

function write() {
  const live = render(read(BASE), read(BUILDER), read(`${READERS}/readers.json`), read(`${READERS}/htpasswd`));
  // The users first, so no policy names a user Zot doesn't yet know.
  put("htpasswd", live.htpasswd);
  put("config", live.config);
}

if (process.argv[1]?.endsWith("zot-access.mjs")) {
  write();
  if (process.argv[2] !== "once") {
    setInterval(() => {
      try {
        write();
      } catch (e) {
        console.error(`zot-access: ${e.message}`);
      }
    }, 10_000);
  }
}
