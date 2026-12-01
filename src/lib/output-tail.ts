/**
 * How much of a run's output afk keeps on its record (AFK-8998): a check's,
 * a delivery's, a deploy's or a build's, each one row's `output`. Its
 * readers are a session, which reads a record through a tool's answer, and
 * a person, on its panel. Claude Code holds an MCP tool's answer to 25,000
 * tokens (`MAX_MCP_OUTPUT_TOKENS`' default), about 100,000 characters at
 * four a token. 16,000 characters is under a sixth of that, so an answer
 * that carries an output beside the rest of its row, as a delivery's does
 * beside its change set and evidence, stays whole.
 * A cell's agent sends no more than this (`CHECK_LOG_TAIL`, pinned to it).
 */
export const OUTPUT_TAIL = 16_000;

/** The last `max` characters of `text`, marked with `…` where it was cut. */
export function tail(text: string, max = OUTPUT_TAIL): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}
