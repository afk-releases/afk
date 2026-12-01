"use client";

import { TODO_KIND_LABEL, toTodoKind, type ListedTodo, type TodoEpic } from "@/lib/domain/todos";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { EpicPillLink } from "./EpicPill";
import { capital, kindSaid } from "./KindGlyph";
import { KindGlyph } from "./KindIcon";
import { SizePill } from "./SizeChip";

/**
 * The line above a todo's title (AFK-3404, drawn by AFK-3411): its epic's
 * pill, then its kind's pill, then its size's (AFK-3406). One
 * component, so the todo's own page can move the line whole (AFK-3451)
 * while the panes beside lists keep it where the epic's pill sat.
 *
 * Nothing renders where there is nothing to say: no epic, and no kind or
 * size yet or never one (an ask or a trust todo, which wear their hold's
 * mark on the row above; a milestone shows its size but not its kind).
 */
export default function TodoPills({
  todo,
  epic,
  onOpenEpic,
}: {
  todo: ListedTodo;
  epic?: TodoEpic | null;
  onOpenEpic?: (epic: TodoEpic) => boolean;
}) {
  const kind = todo.hold || todo.milestoneAt != null ? null : toTodoKind(todo.kind);
  const size = todo.hold ? null : todo.size;
  if (!epic && !kind && !size) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {epic && <EpicPillLink epic={epic} onOpen={onOpenEpic} whole />}
      {kind && <KindPill todo={todo} muted={Boolean(epic)} />}
      {size && <SizePill size={size} />}
    </div>
  );
}

/**
 * The kind's pill: its mark and its word, a button whose popover says what
 * afk reads the todo as and why, so a keyboard and a phone reach the reason
 * the row's mark only shows on hover. Grey beside an epic's pill, as on rows.
 */
function KindPill({ todo, muted }: { todo: ListedTodo; muted: boolean }) {
  const kind = toTodoKind(todo.kind)!;
  const word = capital(TODO_KIND_LABEL[kind]);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Kind: ${word}. What afk reads this as`}
            // Below `lg` the button's box is 44px tall and takes that height on its line, so the box stays inside the line, clear of the header row above and the title below (AFK-4470), and the pill drawn inside it keeps its look (Q8), as the size's pill does.
            className="group inline-flex items-center rounded-full max-lg:min-h-11"
          />
        }
      >
        <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border px-2 text-xs font-medium text-foreground group-hover:bg-muted group-data-popup-open:bg-muted">
          <KindGlyph kind={kind} muted={muted} />
          {word}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(20rem,var(--available-width))] gap-2 text-xs">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <KindGlyph kind={kind} />
          {word}
        </span>
        <p className="text-muted-foreground">{kindSaid(kind, todo.kindReason)}</p>
        <p className="text-muted-foreground">afk reads every todo&apos;s kind and size from its text. Nobody sets either by hand.</p>
      </PopoverContent>
    </Popover>
  );
}
