import { calculateSealedBoxInventory } from "../../shared/box-inventory.mjs";
import type { Lot, Sale } from "../types/app.ts";

export { calculateSaleConsumption, calculateSealedBoxInventory, deriveBoxOpeningEvents } from "../../shared/box-inventory.mjs";
export type { SaleConsumption, SaleConsumptionInput, SaleConsumptionLot, SealedBoxInventory, BoxOpeningEvent } from "../../shared/box-inventory.mjs";

export function calculateBulkSaleAvailability(lot: Pick<Lot, "boxesPurchased" | "packsPerBox">, sales: readonly Sale[]) {
  const packsPerBox = lot.packsPerBox;
  if (!Number.isSafeInteger(lot.boxesPurchased * packsPerBox)) return { packs: 0, boxes: 0 };
  const inventory = calculateSealedBoxInventory(lot, sales);
  return {
    packs: inventory.sealedBoxes * packsPerBox + inventory.loosePacks,
    boxes: inventory.sealedBoxes
  };
}
