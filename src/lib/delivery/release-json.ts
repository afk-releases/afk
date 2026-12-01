/** Where a hub install's version keeps its release.json, relative to the delivered repo: `<hub directory>/release.json`, the install script's first argument; null where the script names none. The copy (`release-copy.ts`) and the train's pins (`pinnedShas`, AFK-7102) read the same file. A leaf, so the train loads no copier for it. */
export function releaseJsonPath(script: string): string | null {
  const hub = script.trim().split(/\s+/)[1];
  return hub ? `${hub}/release.json` : null;
}
