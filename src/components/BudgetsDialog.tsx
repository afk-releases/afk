"use client";

import { useState } from "react";
import type { BudgetPeriodStatus } from "@/lib/domain/chrome-status";
import type { AccountBudgets, AccountWithClients } from "@/lib/domain/clients";
import { failureWords } from "@/lib/client-data";
import { formatSpendUsd } from "@/lib/spend-figures";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAppStatus } from "./StatusProvider";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

const PERIODS = [
  { period: "daily", label: "Daily" },
  { period: "weekly", label: "Weekly" },
  { period: "monthly", label: "Monthly" },
] as const;

/** What a period's spend is called beside its field: "today", "this week", "in October". */
function spentWords(p: BudgetPeriodStatus): string {
  return p.period === "daily" ? "today" : p.period === "weekly" ? "this week" : `in ${p.label}`;
}

/** Warning from 80% of a budget, destructive once it's reached: the meter's tones. */
export function budgetTone(spentUsd: number, budgetUsd: number | null): "neutral" | "warning" | "destructive" {
  if (budgetUsd === null) return "neutral";
  if (spentUsd >= budgetUsd) return "destructive";
  return budgetUsd > 0 && spentUsd / budgetUsd >= 0.8 ? "warning" : "neutral";
}

const TONE_TEXT = { neutral: "text-muted-foreground", warning: "text-warning", destructive: "text-destructive" };

/**
 * A paid account's budgets (AFK-840), off the account's ⋯ menu, as AFK-837's
 * canvas draws them: daily, weekly and monthly in dollars, each optional,
 * each beside what its period has spent and when it resets. The user's
 * alone: no role writes them.
 */
export default function BudgetsDialog({
  account,
  onClose,
  onSaved,
}: {
  account: AccountWithClients;
  onClose: () => void;
  onSaved: (accounts: AccountWithClients[]) => void;
}) {
  const status = useAppStatus()?.budgets?.find((b) => b.accountId === account.id) ?? null;
  const [values, setValues] = useState<Record<keyof AccountBudgets, string>>({
    daily: account.budgets.daily === null ? "" : String(account.budgets.daily),
    weekly: account.budgets.weekly === null ? "" : String(account.budgets.weekly),
    monthly: account.budgets.monthly === null ? "" : String(account.budgets.monthly),
  });
  const [error, setError] = useState<string | null>(null);
  // While the save is out, Save reads Saving…, locked but keeping focus (AFK-10591).
  const [busy, setBusy] = useState(false);
  // An Admin's at All clients, as the route's need says.
  const send = useWrite("PATCH", `/api/accounts/${encodeURIComponent(account.id)}`, { kind: "all" });
  const clients = [...account.clients, ...account.inheriting].map((c) => c.name);
  const whose =
    clients.length === 1 ? `${clients[0]}'s work` : clients.length === 0 ? "work on this account" : "its clients' work";
  const guessed = status?.periods.find((p) => p.period === "monthly")?.guessedUsd ?? 0;

  async function save() {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send<{ accounts?: AccountWithClients[]; error?: string }>({ body: { budgets: values } });
    setBusy(false);
    if (!res.ok || !res.data.accounts) return setError(res.line ?? failureWords(res.status, "", ""));
    onSaved(res.data.accounts);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Budgets for {account.name}</DialogTitle>
          <DialogDescription>
            When any budget is reached, {whose} pauses until that budget resets: no new Dos, and no revivals. Running
            sessions finish their turn, and explorations still start. Days, weeks and months are London time. Leave a
            budget empty to have none.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[5rem_8rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5">
          {PERIODS.map(({ period, label }) => {
            const p = status?.periods.find((x) => x.period === period) ?? null;
            const typed = values[period].trim() === "" ? null : Number(values[period]);
            const tone = p ? budgetTone(p.spentUsd, typed !== null && Number.isFinite(typed) ? typed : null) : "neutral";
            return (
              <div key={period} className="contents">
                <label htmlFor={`budget-${period}`} className="text-sm font-medium">
                  {label}
                </label>
                <div className="relative">
                  <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-sm text-muted-foreground">
                    $
                  </span>
                  <Input
                    id={`budget-${period}`}
                    inputMode="decimal"
                    className="pl-6"
                    placeholder="None"
                    disabled={!send}
                    value={values[period]}
                    onChange={(e) => setValues((v) => ({ ...v, [period]: e.target.value }))}
                  />
                </div>
                <span className={`text-xs ${TONE_TEXT[tone]}`}>
                  {p ? `${formatSpendUsd(p.spentUsd)} ${spentWords(p)} · resets ${p.resets}` : ""}
                </span>
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-1.5 border-t border-border pt-3 text-xs text-muted-foreground">
          <p>
            These are afk&rsquo;s own budgets, counted from each turn&rsquo;s cost at list price
            {account.provider === "bedrock" ? ", plus Bedrock's 10% on regional profiles" : ""}. Set the
            provider&rsquo;s spend limit too
            {account.provider === "anthropic" ? " (the Console's workspace limit for an API key)" : ""}, so the provider
            stops spend even when afk can&rsquo;t.
          </p>
          {guessed > 0 && (
            <p className="text-warning">
              {formatSpendUsd(guessed)} of this month was priced at a guessed rate, because the CLI had no price for a
              model it ran. It counts toward every budget.
            </p>
          )}
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !send} focusableWhenDisabled>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
