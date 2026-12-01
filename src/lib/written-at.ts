/**
 * When a write's answer was worked out, by the server's clock (AFK-3494):
 * a todo pane holds its journey line after an act until a journey answer
 * whose reading began after this (`readAt`), so the line never draws where
 * the todo stood in the order before the act.
 */
export function writtenAt(): string {
  return new Date().toISOString();
}
