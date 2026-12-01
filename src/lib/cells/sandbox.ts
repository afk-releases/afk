/**
 * Which of the hub's cells run their sessions sandboxed (AFK-1135), as each
 * cell's last report of its sessions said: the RuntimeClass its fence names,
 * or null where it names none. A cell that hasn't reported since this server
 * started is unknown (undefined), and nothing is built for it until it has,
 * since a sandboxed cell runs on another architecture than its pool did.
 */

const g = globalThis as unknown as { __afkCellSandboxes?: Map<string, string | null> };
const sandboxes = (g.__afkCellSandboxes ??= new Map());

export function noteCellSandbox(cellId: string, runtimeClass: string | null): void {
  sandboxes.set(cellId, runtimeClass);
}

/** The RuntimeClass a cell's sessions run under: null where none, undefined before its first report. */
export function cellSandbox(cellId: string): string | null | undefined {
  return sandboxes.get(cellId);
}
