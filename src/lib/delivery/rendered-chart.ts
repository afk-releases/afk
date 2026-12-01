/** The afk-cell chart the script rendered: its `### afk-release` line, or the line it says it installs at. */
export function renderedChart(output: string): string | null {
  return output.match(/^### afk-release afk-cell(?:-fence)? \S+ \S+ (\S+)$/m)?.[1] ?? output.match(/at afk-cell (\S+), which the hub names/)?.[1] ?? null;
}
