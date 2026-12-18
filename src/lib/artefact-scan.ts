import { getProduct } from "./store/bound/products";
import { currentRules } from "./redaction-rules";
import { placeFor } from "./check-place";
import { redactedPlaces, scanKey, scannedFiles } from "./artefact-review";
import { secretsVerdict } from "./artefact-secrets";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";

/**
 * The scans a version passes before it leaves afk (the Security standard's
 * *Routes*, an artefact's review link and its publishing): afk's current
 * redaction rules, then gitleaks with main's `.gitleaks.toml` at the
 * product's check place. Sending for review (AFK-14486) and publishing
 * (AFK-14487) each run them, and each words what they find.
 */

/** How a version stands with the scans: passed, still running, or refused in words naming each place, never the value. */
export type VersionScan = { state: "passed" } | { state: "running" } | { state: "refused"; words: string };

/**
 * The redaction rules' reading of a version, then gitleaks' verdict on it:
 * `running` while gitleaks runs, which the first press starts outside the
 * request, so the press is answered before its clone, pod and forks are
 * done (AFK-1806). It fails closed: a product with no repo, a board with no
 * check place, or a scan that stops refuses.
 */
export async function scanVersion(doc: { id: string; productId: string | null }, version: { version: number; title: string; description: string; content: string }): Promise<VersionScan> {
  const files = scannedFiles(version);
  const redacted = redactedPlaces(files, await currentRules());
  if (redacted.length > 0) return { state: "refused", words: `afk's redaction rules read a secret in ${redacted.join(", ")}` };
  const product = doc.productId ? await getProduct(doc.productId) : null;
  const repo = product?.repos.find((r) => r.cloned) ?? product?.repos[0];
  const verdict = secretsVerdict(scanKey(doc.id, version.version, files), () => {
    // A product with no repo, or a board with no check place, can't run gitleaks, so the press fails closed (AFK-14470's answer).
    if (!product || !repo) return { refused: "this artefact's product has no repo for gitleaks to read it under" };
    if (placeFor(product).where === "none") return { refused: "this board has no check place to run gitleaks in" };
    return outsideRequest(() => outsideCount(() => import("./lander").then((l) => l.secretsOfText(product, repo, files))));
  });
  if (verdict.state === "passed" || verdict.state === "running") return { state: verdict.state };
  return { state: "refused", words: verdict.state === "found" ? `gitleaks found a secret in ${verdict.places.join(", ")}` : verdict.words };
}
