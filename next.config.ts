import type { NextConfig } from "next";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";

// Baked at build time so every deployed release can answer "which build am I".
// A dev server reports "dev" — it is not a release.
// An image build (the hub's, AFK-810) has no .git, so it names its commit.
function buildVersion(): string {
  if (process.env.NODE_ENV !== "production") return "dev";
  if (process.env.AFK_BUILD_VERSION) return process.env.AFK_BUILD_VERSION;
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "unknown";
  }
}

// Two dependencies reach their real work through a platform-specific optional
// package, resolved dynamically at runtime and so invisible to file tracing:
// the SDK spawns its CLI from one (without it the deployed instance cannot
// start sessions at all) and sharp loads its libvips binding from another
// (without it the instance cannot resize, so nothing can be pasted into a todo
// — ADR 0009).
//
// The path is asked for rather than guessed, because the answer depends on the
// package manager — npm hoists it to node_modules/<scope>/<pkg>, pnpm hides it
// under node_modules/.pnpm/<pkg>@<version>/node_modules/... A glob written for
// one layout matches nothing under the other and says nothing about it, and
// the failure surfaces only once a release is already serving a build that
// cannot do the thing. Hence the throw: a release that would boot crippled is
// better off never building.
function platformTracingIncludes(pkg: string): string[] {
  const req = createRequire(import.meta.url);

  // The SDK's exports map does not publish ./package.json, so the manifest is
  // reached by resolving the entry point and walking up to the package root.
  let manifestPath = "";
  let optional: Record<string, string> = {};
  for (let dir = path.dirname(req.resolve(pkg)), up = 0; up < 5; up++, dir = path.dirname(dir)) {
    const candidate = path.join(dir, "package.json");
    if (!existsSync(candidate)) continue;
    const parsed = JSON.parse(readFileSync(candidate, "utf8"));
    if (parsed.name !== pkg) continue;
    manifestPath = candidate;
    optional = parsed.optionalDependencies ?? {};
    break;
  }
  if (!manifestPath) {
    throw new Error(`${pkg} resolves, but walking up from its entry point found no package.json`);
  }

  // Only the host's own platform package is ever installed; the other seven are
  // meant to be missing.
  //
  // The path traced is the one node's resolver walks, which is the package
  // sitting beside the SDK in its own scope directory — under npm a real
  // directory, under pnpm a symlink into node_modules/.pnpm. Tracing the
  // symlink's *target* instead is the subtle way to get this wrong: the bytes
  // land in the standalone output, at a path nothing resolves, because file
  // tracing copies the files it is given without recreating the link that made
  // them reachable. Verified by assembling a release into /tmp, away from any
  // ancestor node_modules that would mask it.
  // The directory holding this package — the node_modules its optional
  // dependencies sit in too, which is node's own rule and the only one that
  // works for both shapes: the SDK's platform packages share its scope
  // (@anthropic-ai/…-darwin-arm64) while sharp's are in another entirely
  // (@img/sharp-darwin-arm64), so the package's full name has to come off and
  // the sibling's full name has to go on.
  const home = path.dirname(manifestPath).slice(0, -(pkg.length + 1));
  const platformPkgs = Object.keys(optional);
  const found = platformPkgs.flatMap((name) => {
    const beside = path.join(home, name);
    if (!existsSync(beside)) return [];
    return [`./${path.relative(import.meta.dirname, beside)}/**`];
  });

  if (found.length === 0) {
    throw new Error(
      `${pkg} is installed but none of its ${platformPkgs.length} platform packages resolve — ` +
        `the deployed build would be missing what it loads at runtime. ` +
        `Reinstall dependencies (pnpm install) and build again.`,
    );
  }
  return found;
}

// node-pty loads its binding and its `spawn-helper` from a directory it
// computes at runtime (`lib/utils.js` builds the path out of process.platform
// and process.arch and requires it), so file tracing — which follows static
// requires — sees neither. Without them a released instance loads node-pty
// and then throws `Failed to load native module: pty.node` the first time
// anybody opens a terminal.
//
// Resolved rather than globbed, for the reason platformTracingIncludes gives
// at length: npm and pnpm lay the package out differently, and a path written
// for one matches nothing under the other without saying so. Only this host's
// own directory is traced; the other three in the package are Windows and
// Intel and would be dead weight in the release.
//
// `spawn-helper` rides along with it, and is the one that bites: the
// published tarball carries it *without* the executable bit, so whatever
// spawns a pty from this build must make it executable first.
function nodePtyBinaries(): string[] {
  const req = createRequire(import.meta.url);
  // `main` is ./lib/index.js, so the package root is two directories up.
  const root = path.dirname(path.dirname(req.resolve("node-pty")));
  const dir = path.join(root, "prebuilds", `${process.platform}-${process.arch}`);
  if (!existsSync(dir)) {
    // A compiled build puts them here instead; one of the two must exist.
    const built = path.join(root, "build", "Release");
    if (!existsSync(built)) {
      throw new Error(
        "node-pty is installed but has neither a prebuild for this platform nor a compiled " +
          "build — the deployed instance could not open a terminal. Reinstall (pnpm install) " +
          "and build again.",
      );
    }
    return [`./${path.relative(import.meta.dirname, built)}/**`];
  }
  return [`./${path.relative(import.meta.dirname, dir)}/**`];
}

// The runner (AFK-659) runs from the release's own runner/ by node's type
// stripping, and reaches src/lib by relative imports that file tracing never
// follows. Walked rather than listed: a hand list went stale unnoticed while
// a whole-repo trace carried everything (AFK-1242), and the first session a
// release starts then dies on ERR_MODULE_NOT_FOUND. The wiki attachment
// worker (AFK-10338) runs the same way, from
// process.cwd()/src/lib/wiki-attachments/worker.mts, so it is walked too, as
// are the doc anchors worker (AFK-12957), from src/lib/doc-anchors/worker.mts,
// and the suite reach worker (AFK-14849), from src/lib/suite-reach/worker.mts,
// whose reach.mjs ships with the plugin below.
function runnerImports(): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    // An extensionless specifier names a directory where one shares its
    // stem, as src/lib/domain/ does domain.ts's (AFK-3176): not a module.
    if (seen.has(file) || !existsSync(file) || !statSync(file).isFile()) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const [, spec] of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
      walk(path.join(path.dirname(file), spec));
    }
  };
  for (const entry of ["runner.mts", "account-token.mjs", "aws-session.mjs"]) {
    walk(path.join(import.meta.dirname, "runner", entry));
  }
  walk(path.join(import.meta.dirname, "src", "lib", "wiki-attachments", "worker.mts"));
  walk(path.join(import.meta.dirname, "src", "lib", "doc-anchors", "worker.mts"));
  walk(path.join(import.meta.dirname, "src", "lib", "suite-reach", "worker.mts"));
  return [...seen]
    .map((file) => `./${path.relative(import.meta.dirname, file)}`)
    .filter((rel) => rel.startsWith("./src/"));
}

// A package a module run by node's type stripping imports by name, as it
// sits beside the app in node_modules: the path node's resolver walks, as
// platformTracingIncludes traces, never a pnpm symlink's target.
// Where `files` names some of its files, only those: pdf.js's 38 MB carry
// cmaps, fonts and wasm the worker never loads.
function packageDir(pkg: string, files?: string[]): string[] {
  const dir = path.join(import.meta.dirname, "node_modules", pkg);
  for (const file of files ?? ["package.json"]) {
    if (!existsSync(path.join(dir, file))) {
      throw new Error(`${pkg} is not installed beside the app — a deployed worker that imports it could not start. Reinstall (pnpm install) and build again.`);
    }
  }
  const rel = `./${path.relative(import.meta.dirname, dir)}`;
  return files ? files.map((file) => `${rel}/${file}`) : [`${rel}/**`];
}

// `next build` collects page data and generates static pages in workers of
// their own, each a Node process with its own heap, and by default it starts
// one per core less one: 17 on the M5's host, where the tier's build
// (serve.sh) ran beside the board's server. In a build's last minutes those
// workers paged the server out and held its thread for seconds at a time
// (AFK-2370). So no build takes more than two:
// 17 took a tier build to 12 GB, two to under 4, and two were quicker, since
// afk has few pages to generate. One that would take fewer keeps its own
// count; a session sees only a few cores, so a Do's build took two already.
// AFK_BUILD_CPUS, a positive integer, sets another count.
const BUILD_WORKERS = 2;
function buildWorkers(): number {
  const n = Number(process.env.AFK_BUILD_CPUS);
  if (Number.isInteger(n) && n > 0) return n;
  return Math.min(BUILD_WORKERS, Math.max(1, availableParallelism() - 1));
}

// `next build` would type-check the whole program again, in a worker of its
// own beside the compile's still-held Turbopack heap: a cold build's peak
// (AFK-3133), and 43 to 49 s of each release build. Its check is TypeScript
// 5's of `tsconfig.json` as one program, which now outgrows Node's default
// heap of about 4 GiB, so a build that runs it dies there (AFK-12411). Every
// commit on main has passed the lander's `types` check of the same roots,
// under TypeScript 7's native checker since AFK-8638, and a Do runs
// `pnpm typecheck` on its branch, so no build runs Next's check unless
// AFK_BUILD_SKIP_TYPES=0 asks for it, with room given to it through
// NODE_OPTIONS (it passed at a 12 GB heap). serve.sh, e2e/serve.sh, the
// release train's hub image, a copy's hub image (.afk/environment.yaml,
// AFK-5042) and the local sample's hub image (deploy/local/images.sh,
// AFK-12354) still set AFK_BUILD_SKIP_TYPES=1, which is now the default.
const SKIP_TYPES = process.env.AFK_BUILD_SKIP_TYPES !== "0";

const version = buildVersion();

const nextConfig: NextConfig = {
  // The build's own id (AFK-2875): Next sends it on every client navigation
  // and asset request, and a server answering with another one makes the
  // next navigation a full reload rather than an old bundle asking a new
  // server for its chunks. That matters on a hub, where a rolling update has
  // two builds answering at once. A dev server or an unnamed build has none.
  ...(version === "dev" || version === "unknown" ? {} : { deploymentId: version }),
  // Self-contained server.js under .next/standalone — what the hub image and
  // serve.sh run. Native deps (sharp, node-pty) are file-traced in.
  output: "standalone",
  // No page uses next/image: afk serves its own pictures through /api/assets
  // with stored-file-headers.ts. So `/_next/image`, the optimiser and the
  // decoders behind it, is switched off rather than left reachable by anyone
  // the proxy lets through `/_next/` (AFK-1153).
  images: { unoptimized: true },
  typescript: { ignoreBuildErrors: SKIP_TYPES },
  serverExternalPackages: [
    // PGlite finds its WebAssembly, data and extension files beside its own
    // modules, which a bundle moves: `next build` and a scratch server open
    // the store on it (`pglite:`, AFK-794).
    "@electric-sql/pglite",
    "@anthropic-ai/claude-agent-sdk",
    "sharp",
    "node-pty",
    // The accessibility check (AFK-2045) hands axe-core's `source` to a
    // browser, which defines `axe` only as the package wrote it: bundled, it
    // defined nothing ("axe is not defined").
    "axe-core",
  ],
  outputFileTracingIncludes: {
    "/**": [
      ...platformTracingIncludes("@anthropic-ai/claude-agent-sdk"),
      // sharp's own scope directory holds the libvips package as well as the
      // binding, and both are named in its optionalDependencies, so the same
      // walk finds both.
      ...platformTracingIncludes("sharp"),
      ...nodePtyBinaries(),
      // The platform plugin ships beside the server: sessions load it from
      // process.cwd()/plugin/afk at runtime, invisible to file tracing.
      "./plugin/**",
      // Each session's runner (AFK-659) is spawned from
      // process.cwd()/runner/runner.mts, run by node's own type stripping,
      // and imports src/lib by relative path — none of it reached by tracing.
      "./runner/*.{mts,mjs}",
      ...runnerImports(),
      // The tokenizer the wiki attachment worker imports reads HTML's named
      // references from character-entities, which the worker resolves from
      // node_modules at run time: no bundle carries it there (AFK-10338).
      ...packageDir("character-entities"),
      // pdf.js, which the worker imports for a PDF (AFK-10339): its Node
      // build, and the module it loads as its own worker, beside it.
      ...packageDir("pdfjs-dist", ["package.json", "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]),
      // TypeScript's parser, which the doc anchors worker imports (AFK-12957):
      // its one module, which needs no other of its files to parse.
      ...packageDir("typescript", ["package.json", "lib/typescript.js"]),
      // The files the test adapter serves as a page's attachments on a copy
      // (AFK-10338), read by name at run time.
      "./src/lib/connections/wiki-fixtures/**",
      // An EKS target's token plugin (AFK-2146), which kubectl runs as
      // node process.cwd()/scripts/eks-token.mjs, and the core it imports.
      "./scripts/eks-token.mjs",
      "./src/lib/delivery/eks-aws.mjs",
      // afk's own Geist faces, which the design origin serves (AFK-845),
      // read from process.cwd()/design-fonts at runtime.
      "./design-fonts/**",
      // The sources a journey's recording is stamped by (AFK-3738), hashed
      // from process.cwd() by journey-kit.ts's `recorderStamp`.
      "./src/lib/clip-core.ts",
      "./src/lib/clip-layout.ts",
      "./src/lib/clip-compose.ts",
      "./src/lib/record-compose.ts",
      "./src/lib/journey-blob.ts",
      "./src/lib/journey-test.ts",
      "./src/lib/http-record.ts",
      "./src/lib/http-exchanges.ts",
      "./src/lib/terminal-cast.ts",
      // and what composes a simulator journey's clip inside its Mac job
      // (AFK-3651), read from process.cwd()/src/lib and handed to the job
      // with afk's kit (`COMPOSE_FILES` in journey-kit.ts), beside the
      // clip-core, clip-layout and journey-blob above.
      "./src/lib/job-compose.ts",
      "./src/lib/still-blob.ts",
      "./src/lib/remove-tree.ts",
      "./src/lib/work-class.ts",
      // The store's migration files (AFK-2025), read from
      // process.cwd()/src/lib/store/pg-migrations when a store opens. The
      // README keeps the directory, which the runner refuses to open without.
      "./src/lib/store/pg-migrations/**",
      // query_history's grants (AFK-811), read from
      // process.cwd()/k8s/afk-pg/history-grants.sql at boot.
      "./k8s/afk-pg/history-grants.sql",
      // The code-health reading's script and the wheels it reads lizard
      // from (AFK-10364), which the hub hashes into each reading's tree from
      // process.cwd() (`TOOL_FILES` in src/lib/code-health/tree.ts).
      "./src/lib/code-health/code_health.py",
      "./vendor/code-health/*.whl",
      // afk's starter texts (AFK-3326), read from
      // process.cwd()/src/lib/starter-texts by starter-texts.ts.
      "./src/lib/starter-texts/**",
      // afk's own documents as the lander exports them (AFK-14643), read from
      // process.cwd()/docs/store by afk-docs.ts, which read_afk_docs serves.
      "./docs/store/**",
      // The Terraform job's entrypoint (AFK-2016), which the terraform-job
      // target packs from process.cwd()/deploy/terraform/job at each run.
      "./deploy/terraform/job/entrypoint.sh",
      // with the check both executors hold a plan to a pinned list by (AFK-7276),
      "./deploy/terraform/job/expected-changes.sh",
      // and what a Do's throwaway (AFK-3162) runs and lists, read from
      // process.cwd()/deploy/terraform by delivery/throwaway-job.ts.
      "./deploy/terraform/job/throwaway.sh",
      "./deploy/terraform/job/token-server.py",
      "./deploy/terraform/throwaway/providers.json",
      // What the hub's fixture seed (seed/hub-seed.mjs) reads by its source
      // path beside the server (AFK-4880): the fingerprint's inputs and the
      // still's report. seed-reach.test.ts holds the seed to this list.
      "./src/lib/real-board.ts",
      "./src/lib/fixtures/**",
      // The Mac service (AFK-646) serves its agent, the Mac setup script and
      // its scripts' helper (AFK-695) from process.cwd(), read at request time.
      "./mac-agent/agent.mts",
      "./mac-agent/mac.mjs",
      "./scripts/setup-mac.sh",
    ],
  },
  // A webpack build (e2e/serve.sh's `--webpack`) keeps no persistent cache
  // (AFK-13095). Next gives a production build webpack's filesystem cache
  // with every generation held in memory until the build writes it out
  // (2.8 GB under .next/cache/webpack), and that held cache was the largest
  // part of the server compile's peak: built with e2e's settings at
  // de38165a6, the build's own peak was 5.29 GiB with it and 3.50 GiB
  // without, and the server compile took 49 s rather than 75 s. Every e2e
  // build starts from a fresh tree, so no build read the cache back. A
  // Turbopack build, as the hub image's and serve.sh's are, never calls this
  // function; `turbopack: {}` below is what keeps a plain `next build` from
  // refusing a config with a `webpack` function and none for Turbopack.
  webpack: (config, { dev }) => {
    if (!dev) config.cache = false;
    return config;
  },
  turbopack: {},
  // A session's runner says hello every two seconds and streams its outbox
  // (AFK-659): a dev server's request log, which is the integration tier's
  // run output, would be nothing else.
  // A push to afk's own git remote (AFK-650) passes the sign-in proxy, which
  // keeps only the first 10 MB of a body by default and silently drops the
  // rest: a pack past that would reach `git http-backend` truncated. The
  // proxy holds every body it passes in memory before the route runs, so
  // this is also the most any one request can take of the server
  // (AFK-4077): `PROXY_BODY_MAX` in src/lib/capped-body.ts, which holds a
  // transcript's 256 MiB and afk's remote refuses past. A machine route is
  // held to its own, smaller cap before the proxy copies it
  // (src/lib/body-caps.ts, AFK-8119).
  experimental: {
    // Next runs each webpack compiler in a worker of its own only while the
    // config has no `webpack` function, unless this says so (AFK-13095).
    webpackBuildWorker: true,
    // A Turbopack build keeps no persistent cache where AFK_BUILD_CACHE=0
    // says so, as the hub image's build does (AFK-13158). Next turns
    // Turbopack's filesystem cache on for a production build, and the
    // next-build process holds what it will write out (about 710 MB under
    // .next/cache/turbopack) beside the compile until the build ends. So a
    // cold build's peak, just after the compile with the page-data worker
    // beside it, was 6.06 to 6.41 GiB with it and 4.41 to 5.01 GiB without,
    // built as the hub image builds at ee0dce625. The hub image always
    // builds from a fresh tree and never reads the cache back. A later build
    // in a kept tree, as serve.sh's is, does: 2.0 GiB and about 40 s with
    // the cache against 4.7 to 4.95 GiB and 87 s without, so it stays on
    // there.
    turbopackFileSystemCacheForBuild: process.env.AFK_BUILD_CACHE !== "0",
    proxyClientMaxBodySize: "300mb",
    cpus: buildWorkers(),
  },
  logging: {
    incomingRequests: { ignore: [/^\/api\/runner\//] },
  },
  env: {
    NEXT_PUBLIC_AFK_VERSION: version,
  },
};

export default nextConfig;
