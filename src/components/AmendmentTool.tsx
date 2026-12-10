import { ScrollRegion } from "./ScrollRegion";
import type { AmendmentDetail } from "@/lib/domain/activity";

/** The heading over the tool an amendment licenses (AFK-13479), as the UX words settled it. */
export const TOOL_HEADING = "The tool it declares";

/** What Accept does with it (AFK-13479, the Security standard's Card answers). */
export const TOOL_ACCEPT_LINE =
  "Accept also declares this tool, word for word, if the ops manager or the session that filed this sets it within 14 days. Any other declaration of it reaches you as a separate Question.";

/**
 * The tool declaration an amendment licenses (AFK-13479), beside its
 * change: its lines in the block set_tool's own Question draws, then what
 * Accept does with it while it waits. Nothing where it carries none.
 */
export function AmendmentTool({ tool, settled }: { tool: AmendmentDetail["tool"]; settled: boolean }) {
  if (!tool) return null;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">{TOOL_HEADING}</h3>
      <ScrollRegion
        as="pre"
        label={`${TOOL_HEADING}: ${tool.name}`}
        className="max-h-72 overflow-y-auto rounded border border-border bg-card px-2 py-1.5 font-mono text-xs break-words whitespace-pre-wrap"
      >
        {tool.lines.join("\n")}
      </ScrollRegion>
      {!settled && <p className="text-xs leading-normal text-muted-foreground">{TOOL_ACCEPT_LINE}</p>}
    </div>
  );
}
