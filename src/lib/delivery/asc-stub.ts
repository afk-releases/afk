import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afkHome } from "../repo-path";

/**
 * App Store Connect's on-sale build, as the integration tier and the suite
 * see it (AFK-1142): what a target whose `api` is `stub://asc` talks to,
 * since no tier holds a real App Store Connect key.
 *
 * It answers only the two reads a chain's `floor` gate makes, in App Store
 * Connect's documented JSON:API shapes: the app by its bundle id, and the
 * app's version on sale with its build. What is on sale is read on every
 * request from `asc-stub.json` in afk's home, `{ "<bundle id>": "<build>" }`,
 * so the tier's seed sets it and a Do driving the tier moves it by editing
 * the file; a bundle id it doesn't name has nothing on sale. Only `stub://`
 * reaches it, and only on the tier or in the suite.
 */

const FILE = "asc-stub.json";

let override: Record<string, string> | null = null;

/** For the suite: what is on sale, in place of the file; null goes back to the file. */
export function setAscStubForTests(onSale: Record<string, string> | null): void {
  override = onSale;
}

function onSale(): Record<string, string> {
  if (override) return override;
  const file = path.join(/*turbopackIgnore: true*/ afkHome(), FILE);
  if (!existsSync(/*turbopackIgnore: true*/ file)) return {};
  return JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as Record<string, string>;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const ascStubFetch: typeof fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const p = url.pathname.replace(/^\/+/, "/");
  const sold = onSale();
  if (p === "/v1/apps") {
    const bundleId = url.searchParams.get("filter[bundleId]") ?? "";
    return json(200, { data: bundleId ? [{ type: "apps", id: `app-${bundleId}`, attributes: { bundleId } }] : [] });
  }
  const m = /^\/v1\/apps\/app-(.+)\/appStoreVersions$/.exec(p);
  if (m) {
    const build = sold[m[1]];
    if (!build || url.searchParams.get("filter[appStoreState]") !== "READY_FOR_SALE") return json(200, { data: [] });
    return json(200, {
      data: [{ type: "appStoreVersions", id: `version-${build}`, attributes: { versionString: "1.0", appStoreState: "READY_FOR_SALE" }, relationships: { build: { data: { type: "builds", id: `build-${build}` } } } }],
      included: [{ type: "builds", id: `build-${build}`, attributes: { version: build } }],
    });
  }
  return json(404, { errors: [{ title: "Not found", detail: `the tier's App Store Connect answers no ${p}` }] });
};
