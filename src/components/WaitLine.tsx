"use client";

import { useState } from "react";
import { BellRing, Download, Hourglass, KeyRound, RotateCw, Truck } from "lucide-react";
import type { ListedTodo, TodoAwait } from "@/lib/domain/todos";
import { isAwaiting, whatLiftsIt } from "@/lib/awaits";
import { waitsOnWords } from "@/lib/wait-kinds";
import { holdAfter } from "./journey-hold";
import { formatDay } from "@/lib/scheduled";
import { Button } from "@/components/ui/button";
import { useWrite } from "./useWrite";
import RefText from "./RefText";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

const ICON: Record<TodoAwait["kind"], typeof Hourglass> = {
  install: Download,
  colima_restart: RotateCw,
  check: KeyRound,
  written: Hourglass,
  delivery: Truck,
  occurrence: BellRing,
};

/**
 * What a todo waits on, and what lifted it (AFK-1180), under its title on
 * the todo page and in its pane: "Waits on An install carrying
 * b42c2dd", in the scheduled line's register, since waiting work is not
 * work yet either. Lift takes it off by hand, which is how a written
 * condition is lifted once it holds, a refusal read under the line
 * (AFK-11246). Once lifted, the line saying what lifted it stays, muted,
 * while the todo is open.
 */
export default function WaitLine({ todo }: { todo: Pick<ListedTodo, "id" | "productId" | "state" | "awaits" | "awaitLifted"> & Partial<Pick<ListedTodo, "awaitRecheckOn">> }) {
  const [lifting, setLifting] = useState(false);
  const { failure, saying } = usePressFailure();
  // A Viewer reads the wait, and has no Lift (AFK-1267).
  const send = useWrite("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
  if (isAwaiting(todo)) {
    const wait = todo.awaits!;
    const Icon = ICON[wait.kind];
    async function lift() {
      if (!send) return;
      setLifting(true);
      try {
        // Its line held until a journey read after the lift lands (AFK-3494).
        holdAfter(todo, await saying("Could not lift the wait", send({ body: { awaits: null } })));
      } finally {
        setLifting(false);
      }
    }
    return (
      <>
        <p
          className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs font-medium text-info"
          title={`${whatLiftsIt(wait)} ${
            todo.awaitRecheckOn
              ? `If it is still blocked after ${formatDay(todo.awaitRecheckOn)}, the Delivery lead asks the filer about it.`
              : "The Delivery lead asks the filer about it if nothing is moving it."
          }`}
        >
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate has-[:focus-visible]:whitespace-normal has-[:focus-visible]:overflow-visible"><RefText text={`Waits on ${waitsOnWords(wait)}`} /></span>
          {send && (
            <Button variant="ghost" size="xs" className="ml-auto shrink-0" disabled={lifting} onClick={() => void lift()}>
              {lifting ? "Lifting…" : "Lift"}
            </Button>
          )}
        </p>
        <PressRefusal line={failure} />
      </>
    );
  }
  if (todo.state !== "open" || !todo.awaitLifted) return null;
  return <p className="mt-0.5 text-xs text-muted-foreground"><RefText text={todo.awaitLifted} /></p>;
}
