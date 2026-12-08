import type { Lot, Sale } from "../../types/app.ts";
import type { SalesMethodContext } from "../context/commerce.ts";
import type { PersistenceOutcome } from "../shared/persistence-outcomes.ts";
import { captureWorkspaceScopeGuard } from "../workspace-scope.ts";
import { confirmAwaitingReceiptConsumption } from "./sales-preorder-confirmation.ts";

export function requiresSaleReceiptConfirmation(lot: Lot | undefined, pending: Sale, previous: Sale | null): lot is Lot {
  if (!lot?.expectedReceiptDate || pending.type === "wheel") return false;
  const units = (sale: Sale | null) => Math.max(0, Number(sale?.packsCount) || 0);
  return units(pending) > units(previous);
}

export async function confirmSaleReceipt(
  context: SalesMethodContext, lot: Lot
): Promise<Extract<PersistenceOutcome, { kind: "skipped" }> | null> {
  const isCurrentScope = captureWorkspaceScopeGuard(context);
  const confirmed = await confirmAwaitingReceiptConsumption({
    askConfirmation: context.askConfirmation.bind(context),
    getLots: () => context.lots,
    isCurrentScope,
    language: context.preferredLanguage
  }, { lotIds: [lot.id], confirmLabelKey: "salesPreorderConfirmAction" });
  if (context.currentLotId !== lot.id) return { kind: "skipped", reason: "stale-scope" };
  if (!confirmed) return { kind: "skipped", reason: isCurrentScope() ? "cancelled" : "stale-scope" };
  return null;
}
