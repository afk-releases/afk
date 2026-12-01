/**
 * The environment a pod's session runs its commands in (AFK-5869): its
 * toolchain's, layered as the devcontainer CLI layers it, under afk's own.
 *
 * Beneath everything, the image's `ENV`, as the container runtime put it in
 * the runner's own `process.env`; then devcontainer.json's `containerEnv`
 * (over a Compose main service's `environment`); then its `remoteEnv`; and
 * over all three the boot's env, afk's. A name afk sets, and every name the
 * CLI or kiro-cli reads to choose its model, account or settings, comes from
 * afk alone, so the product's layers never carry it.
 *
 * Pure, and only erasable TypeScript: the runner runs it under Node's own
 * type stripping.
 */

/** devcontainer.json's two layers, as a build's spec keeps them. */
export interface ToolchainEnv {
  container: Record<string, string>;
  remote: Record<string, string>;
}

/** What a session's pod carries where its product has no toolchain of its own: the image's `ENV` alone. */
export const NO_TOOLCHAIN_ENV: ToolchainEnv = { container: {}, remote: {} };

/**
 * The layers a build's spec keeps. A spec read before the two were kept apart
 * has them merged in `env`, remoteEnv over containerEnv, applied as one layer
 * until the toolchain builds again.
 */
export function toolchainEnvOf(spec: { env?: Record<string, string>; containerEnv?: Record<string, string>; remoteEnv?: Record<string, string> }): ToolchainEnv {
  if (spec.containerEnv || spec.remoteEnv) return { container: { ...spec.containerEnv }, remote: { ...spec.remoteEnv } };
  return { container: { ...spec.env }, remote: {} };
}

/** Names whose value is afk's alone: its own, the CLI's and kiro-cli's, and the way out of the pod in either case. */
const AFK_ONLY = /^(AFK_|ANTHROPIC_|CLAUDE|KIRO_)|^(https?|all|no)_proxy$/i;

/** Whether a product's layer may set `name` beneath `afk`, the boot's env. */
export function productMaySet(name: string, afk: Record<string, string>): boolean {
  return !(name in afk) && !AFK_ONLY.test(name);
}

/**
 * A devcontainer.json value with its variables resolved: `${containerEnv:NAME}`
 * against what lies beneath, and `${localEnv:NAME}` to its default
 * (`${localEnv:NAME:default}`) or empty, since a pod has no local machine.
 * Any other variable is left as written.
 */
export function resolveValue(value: string, beneath: Record<string, string | undefined>): string {
  return value.replace(/\$\{(containerEnv|localEnv|env):([^}:]+)(?::([^}]*))?\}/g, (_all, kind: string, name: string, fallback: string | undefined) =>
    kind === "containerEnv" ? (beneath[name] ?? fallback ?? "") : (fallback ?? ""),
  );
}

/**
 * The session's env: `image` (the runner's own `process.env`), `layers` over
 * it, `afk` over all. What afk alone may set is dropped from each layer
 * before the next resolves against it, so no `${containerEnv:…}` copies an
 * afk, model or proxy value into another name.
 */
export function sessionEnv(image: Record<string, string | undefined>, layers: ToolchainEnv, afk: Record<string, string>): Record<string, string> {
  const own: Record<string, string> = {};
  for (const [k, v] of Object.entries(image)) if (v !== undefined && productMaySet(k, afk)) own[k] = v;
  for (const layer of [layers.container, layers.remote]) {
    const beneath = { ...own };
    for (const [k, v] of Object.entries(layer)) if (productMaySet(k, afk)) own[k] = resolveValue(v, beneath);
  }
  return { ...own, ...afk };
}
