import { accountLaunch, aliasPins } from "../account-token";
import { FIRST_PARTY_PINS } from "../guardrails/cli-launch";
import { kiroTelemetryHost } from "../kiro-fence";
import { isPaidProvider, providerMapsModels, type Account } from "../domain/clients";

/*
 * What a session's pod is given in place of its Claude credential, where its
 * account goes through the gateway (AFK-990): the route's shape, the pod's
 * stand-ins and the CLI's env. Apart from `orders.ts`, which writes the
 * gateway's credentials, so a pod's start builds its launch without loading
 * the orders (AFK-8853).
 */

/**
 * How a client's account reaches its provider through the gateway, as far as
 * AFK-990's probe allows: an API key and a subscription's long-lived
 * `setup-token` on the model listener, Bedrock re-signed (or its API key
 * swapped) on the inspected Bedrock host, and a Kiro seat's key put in on its
 * region's two hosts (AFK-6740), only ever through the account's own slot.
 * Agent Platform and Foundry aren't proved through it, so their credentials
 * still go to the pod.
 */
export type ClaudeRoute =
  | { kind: "model"; header: "x-api-key" | "authorization"; value: string }
  | { kind: "kiro"; region: string; value: string; profileArn?: string }
  | { kind: "bedrock"; region: string; property: "credentials" | "value"; value: string }
  | { kind: "bedrock"; region: string; property: "rolesAnywhere"; trust: { trustAnchorArn: string; profileArn: string; roleArn: string } }
  | null;

/** The env, settings and files a pod is given in place of its Claude credential, where its account goes through the gateway. */
export interface GatewayLaunch {
  env: Record<string, string>;
  settings: Record<string, unknown>;
  /** Whether the account's own helper files and env are left out of the pod. */
  routed: boolean;
}

/** The pod's stand-in for a credential: says what it is, and that the gateway holds the real one. */
export function placeholderFor(envVar: string): string {
  return `afk-gateway-placeholder-${envVar}`;
}

/**
 * What a pod's CLI gets in place of its account's own launch, where the
 * account goes through the gateway: the account's env with no secret in it,
 * and nothing of the secret written anywhere. Nor the session's gateway
 * token (AFK-9773): `gateway` names its runner's forwarder, which puts the
 * token on, so the CLI holds only placeholders. Elsewhere, its own launch.
 */
export async function gatewayLaunch(account: Account, sessionDir: string, route: ClaudeRoute, gateway: { model: string; telemetry?: string }): Promise<GatewayLaunch> {
  if (!route) {
    const own = await accountLaunch(account, sessionDir, { session: true });
    return { env: own.env, settings: own.settings, routed: false };
  }
  const paid: Record<string, string> = isPaidProvider(account.provider) ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } : {};
  if (route.kind === "kiro") {
    // kiro-cli holds a stand-in (AFK-6740, term 5): the gateway overwrites its Authorization with the key, and its
    // proxy env is the pod's own (`gatewayEnv`). The key is never in its env, argv, config or a file in the pod.
    // Its engine's telemetry ignores the proxy (AFK-7065), so it is pointed at the forwarder's telemetry listener,
    // which puts the session's token on (AFK-9773); with an endpoint of its own the engine sends no credential of its
    // own, so it is given no OTLP headers.
    const telemetry: Record<string, string> = gateway.telemetry && kiroTelemetryHost(route.region) ? { OTEL_EXPORTER_OTLP_ENDPOINT: gateway.telemetry } : {};
    return { env: { KIRO_API_KEY: placeholderFor("KIRO_API_KEY"), ...telemetry }, settings: {}, routed: true };
  }
  if (route.kind === "bedrock") {
    // The CLI sends Bedrock's requests unsigned, through the proxy; the gateway signs them.
    const pins = providerMapsModels(account.provider) ? aliasPins(account.modelMap) : {};
    return {
      env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: route.region, CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1", ...pins, ...paid },
      settings: {},
      routed: true,
    };
  }
  // A placeholder is its key: the forwarder puts the session's token on, and
  // the gateway swaps in the real one (AFK-9773). A base URL on a gateway turns the CLI's MCP tool search off unless it is
  // asked for (AFK-5589), and the listener passes its deferred tools through.
  // A subscription or API key maps no model, so its aliases are pinned as its own launch pins them (AFK-15171).
  const listener = { ANTHROPIC_BASE_URL: gateway.model, ENABLE_TOOL_SEARCH: "true", ...FIRST_PARTY_PINS };
  return route.header === "x-api-key"
    ? { env: { ...listener, ...paid }, settings: { apiKeyHelper: `printf '%s\\n' ${placeholderFor("ANTHROPIC_API_KEY")}` }, routed: true }
    : { env: { ...listener, CLAUDE_CODE_OAUTH_TOKEN: placeholderFor("CLAUDE_CODE_OAUTH_TOKEN"), ...paid }, settings: {}, routed: true };
}
