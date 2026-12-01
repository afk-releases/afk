/**
 * e2e/playwright.config.ts's global setup (AFK-5158): where the copy is
 * reached through a proxy that wants credentials, as a cell pod's gateway
 * does, a relay on loopback that adds them (e2e/proxy.ts), named to the
 * workers in E2E_PROXY_RELAY, and stopped at teardown. Where that proxy
 * re-signs the copy's host with its CA, the keys the browser pins for it
 * (`gatewayPins`, AFK-6584), named to the workers in E2E_GATEWAY_PINS.
 */
import { browserProxy, gatewayPins, PINS_VAR, RELAY_VAR, startRelay } from "./proxy";

export default async function proxyRelay(): Promise<(() => Promise<void>) | undefined> {
  const given = process.env.E2E_BASE_URL?.trim() || null;
  const pins = await gatewayPins(given);
  if (pins.length > 0) process.env[PINS_VAR] = pins.join(",");
  const target = browserProxy(given);
  if (!target?.username && !target?.password) return undefined;
  const relay = await startRelay(target);
  process.env[RELAY_VAR] = relay.server;
  return relay.close;
}
