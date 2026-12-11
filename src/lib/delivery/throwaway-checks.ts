/**
 * What afk refuses in a throwaway root before its Job starts (AFK-3162), by
 * reading the root's configuration as the commit holds it, never its plan.
 * Branch Terraform runs as the sandbox runner, so the Security standard's
 * *Throwaway clouds* refuses the ways it could run a command, reach out, or
 * load code of its own with the runner's token:
 *
 * - a provisioner of any kind (`local-exec`, `remote-exec`, `file`);
 * - an `external` or `http` data source;
 * - a module from anywhere but the packed tree (a relative path);
 * - a provider missing from the root's lock file, or locked at a source or
 *   version afk's list (deploy/terraform/throwaway/providers.json) doesn't
 *   hold;
 * - a backend other than azurerm, whose state afk points at the sandbox's
 *   container.
 *
 * The refusals of a provisioner, a provider's `exec` plugin or `config_path`,
 * and the external and http data sources read every packed file raw, as bytes, so no string, comment or
 * interpolation can hide a block from them: a file that only names one in a
 * string or comment is refused as well. The rest reads the configuration as
 * HCL, but none of it is what stops a command or a reach: Terraform installs
 * only the providers the lock file and afk's mirror hold (the executor's CLI
 * config), and the proxy passes only Azure's endpoints and the state store.
 *
 * It reads fail-closed: a symlink or a submodule anywhere in the packed tree,
 * which Terraform follows to a path this reader never sees, is refused
 * outright, as is a `.tf.json` file, which this reader doesn't parse, a data
 * label written with an escape, and the word `provisioner` anywhere at all,
 * comments and strings included. The executor then installs Terraform and
 * every provider only from the sandbox's mirror, each checked against afk's
 * list (deploy/terraform/job/throwaway.sh).
 */

/** One entry of afk's provider list. */
export interface ListedProvider {
  source: string;
  version: string;
  os: string;
  arch: string;
  filename: string;
  url: string;
  sha256: string;
}

/** A file of the packed tree: its path under /work, and its text. */
export interface TreeFile {
  path: string;
  text: string;
  /** Its git mode where it isn't a plain file: a symlink (120000) or a submodule (160000), refused unread. */
  mode?: string;
}

/** Strip comments, keeping strings, so a scan sees code and quoted text apart. Strings become `"…"` with their raw content kept. */
export function code(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "#" || (c === "/" && n === "/")) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else if (c === "<" && n === "<" && /^<<-?([A-Za-z_][\w-]*)\r?\n/.test(text.slice(i))) {
      // A heredoc is a string: kept as one, to its closing marker.
      const m = /^<<-?([A-Za-z_][\w-]*)\r?\n/.exec(text.slice(i))!;
      const end = new RegExp(`\\n[ \\t]*${m[1]}[ \\t]*(\\r?\\n|$)`).exec(text.slice(i + m[0].length));
      const body = end ? text.slice(i + m[0].length, i + m[0].length + end.index) : text.slice(i + m[0].length);
      out += JSON.stringify(body.replace(/\s+/g, " "));
      i = end ? i + m[0].length + end.index + end[0].length : text.length;
    } else if (c === '"') {
      let j = i + 1;
      let depth = 0;
      while (j < text.length) {
        if (text[j] === "\\") j += 2;
        else if (text[j] === "$" && text[j + 1] === "{") (depth++, (j += 2));
        else if (depth && text[j] === "}") (depth--, j++);
        else if (!depth && text[j] === '"') break;
        else j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The code outside strings, each string blanked to `""`: where a keyword can only be code. */
const bare = (c: string) => c.replace(/"(?:\\.|\$\{[^}]*\}|[^"\\])*"/g, '""');

/** Each block of a type: its labels (unquoted), and its body's text. */
export function blocks(c: string, type: string): { labels: string[]; raw: string[]; body: string }[] {
  const found: { labels: string[]; raw: string[]; body: string }[] = [];
  const head = new RegExp(`(^|[\\s}])${type}((?:\\s+(?:"(?:\\\\.|[^"\\\\])*"|[A-Za-z_][\\w-]*))*)\\s*\\{`, "g");
  for (let m = head.exec(c); m; m = head.exec(c)) {
    const raw = [...m[2].matchAll(/"((?:\\.|[^"\\])*)"|([A-Za-z_][\w-]*)/g)].map((l) => l[1] ?? l[2]);
    let depth = 1;
    let j = m.index + m[0].length;
    const start = j;
    while (j < c.length && depth) {
      if (c[j] === '"') {
        j++;
        while (j < c.length && c[j] !== '"') j += c[j] === "\\" ? 2 : 1;
      } else if (c[j] === "{") depth++;
      else if (c[j] === "}") depth--;
      j++;
    }
    found.push({ raw, labels: raw, body: c.slice(start, j - 1) });
  }
  return found;
}

/** An attribute's string value in a block's body, where it is a plain string. */
function attr(body: string, name: string): string | null {
  const m = new RegExp(`(^|\\s)${name}\\s*=\\s*"((?:\\\\.|[^"\\\\$])*)"`).exec(body);
  return m ? m[2] : null;
}

/**
 * A block body's own arguments, at its top level: every nested object, list,
 * call or block blanked, so a key inside an argument's value (`x = { source =
 * "./ok" }`) can't be read as the block's own.
 */
export function topLevel(body: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"') {
      // To its closing quote, past any ${…} inside it, as code() reads strings.
      let j = i + 1;
      let interp = 0;
      while (j < body.length) {
        if (body[j] === "\\") j += 2;
        else if (body[j] === "$" && body[j + 1] === "{") (interp++, (j += 2));
        else if (interp && body[j] === "}") (interp--, j++);
        else if (!interp && body[j] === '"') break;
        else j++;
      }
      if (depth === 0) out += body.slice(i, j + 1);
      i = j;
    } else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * A module block's own `source`, or null, which refuses it. Fail-closed: the
 * body (strings, nested values and templates included) must name `source =`
 * exactly once, and that once must be the block's own top-level argument, a
 * plain string with no template in it. So nothing inside another argument's
 * value, an object key or a `${…}`, can be read as where the module comes from.
 */
export function moduleSource(body: string): string | null {
  if ((body.match(/(^|[^\w-])source\s*=/g) ?? []).length !== 1) return null;
  const top = topLevel(body);
  if ((bare(top).match(/(^|\s)source\s*=/g) ?? []).length !== 1) return null;
  const value = attr(top, "source");
  return value === null || /\$\{|%\{/.test(value) ? null : value;
}

/** The providers a lock file locks: each source with its version. */
export function lockedProviders(lock: string): Map<string, string> {
  const locked = new Map<string, string>();
  for (const b of blocks(code(lock), "provider")) {
    const v = attr(b.body, "version");
    if (b.labels[0] && v) locked.set(b.labels[0], v);
  }
  return locked;
}

/** A provider's source as the lock file writes it: `hashicorp/azurerm` is `registry.terraform.io/hashicorp/azurerm`. */
export function fullSource(source: string): string {
  const s = source.toLowerCase();
  return s.split("/").length === 2 ? `registry.terraform.io/${s}` : s;
}

/**
 * Why the root at `root` (a directory of the packed tree) can't run in the
 * sandbox, each reason a line; none where it can. `files` is every file
 * packed beside it, afk's modules included, since a module's code runs with
 * the runner's token as the root's does.
 */
export function throwawayRefusals(all: TreeFile[], root: string, listed: ListedProvider[]): string[] {
  const why: string[] = [];
  // A link is followed by tar and Terraform to a path no listing here names: refused wherever it sits, reached or not.
  for (const f of all.filter((f) => f.mode)) why.push(`${f.path} is ${f.mode === "120000" ? "a symlink" : f.mode === "160000" ? "a submodule" : `of git mode ${f.mode}`}, which afk refuses unread`);
  // What refuses running a command or reaching out is read raw, over every file packed, reached or not: no string,
  // comment or interpolation is told apart, so none can hide a block from it. A file that only names one is refused too.
  for (const f of all.filter((f) => !f.mode)) {
    if (/\.tf\.json$/.test(f.path)) why.push(`${f.path} is Terraform's JSON syntax, which afk doesn't read before init: write it as .tf`);
    if (!f.path.endsWith(".tf")) continue;
    if (/provisioner/.test(f.text)) why.push(`${f.path} names a provisioner, which runs a command with the runner's token: afk refuses the word anywhere, read raw`);
    // A provider's exec plugin (kubernetes, helm) runs a command too, and a kubeconfig named by path can carry one.
    if (/(^|[^\w-])exec([^\w-]|$)/.test(f.text)) why.push(`${f.path} names exec, as a provider's exec plugin runs a command: afk refuses the word anywhere, read raw`);
    if (/config_paths?/.test(f.text)) why.push(`${f.path} names config_path, a kubeconfig whose exec plugin would run a command: afk refuses it anywhere, read raw`);
    // Between the keyword and its label, whitespace or comments of either kind, as HCL allows.
    const gap = String.raw`(?:\s|/\*[\s\S]*?\*/|(?:#|//)[^\n]*\n)+`;
    const data = new RegExp(String.raw`(^|[^\w.-])data${gap}("?)(external|http)\2(?=[\s{"/#])`).exec(f.text);
    if (data) why.push(`${f.path} uses the ${data[3]} data source, which ${data[3] === "external" ? "runs a program" : "reaches out"} with the runner's token`);
    if (new RegExp(String.raw`(^|[^\w.-])data${gap}"[^"\n]*\\`).test(f.text)) why.push(`${f.path} names a data source with an escape, which afk refuses unread`);
  }
  // Which providers the root needs: the root and the modules it reaches load, and nothing else packed beside it. This
  // only says early what init refuses anyway, since Terraform installs from the lock file and afk's mirror alone.
  const reached = reachedDirs(all, root);
  const files = all.filter((f) => !f.mode && reached.has(dirOf(f.path)));
  const tf = files.filter((f) => f.path.endsWith(".tf"));
  const providerNames = new Set<string>();
  const declared = new Map<string, string>();
  let backend: string | null | undefined;
  for (const f of tf) {
    const c = code(f.text);
    for (const d of blocks(c, "data")) {
      const type = d.raw[0] ?? "";
      if (type) providerNames.add(type.split("_")[0]);
    }
    for (const r of blocks(c, "resource")) if (r.raw[0]) providerNames.add(r.raw[0].split("_")[0]);
    for (const m of blocks(c, "module")) {
      const source = moduleSource(m.body);
      if (source === null || !/^\.\.?\//.test(source) || /\/\/|\\|\?/.test(source)) {
        why.push(`${f.path}'s module ${m.raw[0] ?? "?"} comes from ${source === null ? "a source afk can't read" : JSON.stringify(source)}: a throwaway's modules come only from the packed tree, by a relative path`);
      } else {
        const resolved = joinPath(dirOf(f.path), source);
        if (resolved.startsWith("../") || resolved === "..") why.push(`${f.path}'s module ${m.raw[0] ?? "?"} reaches ${source}, outside the packed tree`);
      }
    }
    for (const t of blocks(c, "terraform")) {
      // A module's required_providers names its providers' sources too (aks-hub's azure/azapi).
      for (const rp of blocks(t.body, "required_providers")) {
        for (const m of rp.body.matchAll(/(^|\s)([A-Za-z_][\w-]*)\s*=\s*\{([^}]*)\}/g)) {
          const source = attr(m[3], "source");
          if (!declared.has(m[2]) || dirOf(f.path) === root) declared.set(m[2], fullSource(source ?? `hashicorp/${m[2]}`));
        }
      }
      if (dirOf(f.path) !== root) continue;
      for (const b of blocks(t.body, "backend")) backend = b.raw[0] ?? null;
      if (/(^|\s)cloud\s*\{/.test(bare(t.body))) why.push(`${f.path} names Terraform Cloud as its backend: a throwaway's state is the sandbox's`);
    }
  }
  if (backend !== "azurerm") why.push(backend === undefined ? `${root} names no backend: a throwaway root keeps its state in the sandbox's container, by a backend "azurerm" block` : `${root}'s backend is ${backend}, not azurerm: a throwaway's state is the sandbox's container`);
  // Every provider the root uses, by its required_providers entry, or by a type's prefix (hashicorp's by default).
  const terraformBuiltIn = new Set(["terraform"]);
  for (const name of providerNames) if (!declared.has(name) && !terraformBuiltIn.has(name)) declared.set(name, fullSource(`hashicorp/${name}`));
  const lockFile = all.find((f) => f.path === `${root}/.terraform.lock.hcl`);
  if (!lockFile) {
    why.push(`${root} has no .terraform.lock.hcl: every provider a throwaway runs is locked, and in afk's list`);
    return why;
  }
  const locked = lockedProviders(lockFile.text);
  const bySource = new Map(listed.map((p) => [p.source, p]));
  for (const [name, source] of declared) {
    if (!locked.has(source)) why.push(`${root} uses provider ${name} (${source}), which its lock file doesn't lock`);
  }
  for (const [source, version] of locked) {
    const l = bySource.get(source);
    if (!l) why.push(`${root}'s lock file locks ${source}, which isn't in afk's provider list`);
    else if (l.version !== version) why.push(`${root}'s lock file locks ${source} ${version}, and afk's list holds ${l.version}: change one to match (deploy/terraform/throwaway/providers.sh)`);
  }
  return why;
}

/**
 * What the executor fetches from the mirror for a root's lock file: each
 * locked provider, as afk's list holds it, then every Terraform the list
 * holds, newest first, of which the executor runs the first the mirror
 * serves (AFK-13922).
 */
export function mirrorFor(lock: string, listed: ListedProvider[]): ListedProvider[] {
  const locked = lockedProviders(lock);
  const newest = (a: ListedProvider, b: ListedProvider) => {
    const [x, y] = [a, b].map((p) => p.version.split(".").map(Number));
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] ?? 0) !== (x[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  };
  return [...listed.filter((p) => p.source !== "terraform" && locked.get(p.source) === p.version), ...listed.filter((p) => p.source === "terraform").sort(newest)];
}

/** The directories Terraform loads for a root: the root, and each module directory its module blocks reach, by relative source. */
export function reachedDirs(files: TreeFile[], root: string): Set<string> {
  const reached = new Set([root]);
  const queue = [root];
  while (queue.length) {
    const dir = queue.shift()!;
    for (const f of files.filter((f) => f.path.endsWith(".tf") && dirOf(f.path) === dir)) {
      for (const m of blocks(code(f.text), "module")) {
        const source = moduleSource(m.body);
        if (!source || !/^\.\.?\//.test(source)) continue;
        const target = joinPath(dir, source);
        if (!reached.has(target)) (reached.add(target), queue.push(target));
      }
    }
  }
  return reached;
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");

function joinPath(dir: string, rel: string): string {
  const parts = dir === "." ? [] : dir.split("/");
  for (const s of rel.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push("..");
    } else parts.push(s);
  }
  return parts.join("/") || ".";
}
