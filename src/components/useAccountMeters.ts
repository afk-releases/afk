"use client";

import { useMemo } from "react";
import type { AccountBudgetStatus, AccountLimitStatus } from "@/lib/domain/chrome-status";
import { adminAll } from "@/lib/sight";
import { useSight } from "./SightProvider";
import { useAppStatus } from "./StatusProvider";

/**
 * The model accounts' meters and budgets off the chrome's status (AFK-8508):
 * `null` until it answers, and `"withheld"` for anyone but an Admin at All
 * clients, whom `/api/status` sends none (`statusFor` in its route), so no
 * place reads that empty list as no budget set and no reading made.
 */
export function useAccountMeters(): { limits: Map<string, AccountLimitStatus>; budgets: Map<string, AccountBudgetStatus> } | "withheld" | null {
  const status = useAppStatus();
  const ownsAll = adminAll(useSight());
  return useMemo(() => {
    if (!ownsAll) return "withheld";
    if (!status) return null;
    return {
      limits: new Map(status.limits.map((l) => [l.accountId, l])),
      budgets: new Map((status.budgets ?? []).map((b) => [b.accountId, b])),
    };
  }, [ownsAll, status]);
}
