import { HttpError } from "../auth";
import { calculateSealedBoxInventory } from "../../shared/box-inventory.cjs";
import type { SaleConsumptionInput } from "../../shared/box-inventory.cjs";

type StoredRecord = Record<string, unknown>;
type StoredSales = ReadonlyMap<string, StoredRecord>;
const TOTAL = "__total__";
const invalidConfiguration = "Sale inventory configuration is invalid.";
const invalidConsumption = "A stored sale has invalid inventory consumption.";
const missingPurchase = "Sale references a singles purchase that does not exist.";

function asRecord(value: unknown): StoredRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as StoredRecord : null;
}

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkedAdd(left: number, right: number, message = invalidConsumption): number {
  const total = left + right;
  if (!Number.isSafeInteger(total)) throw new HttpError(409, message);
  return total;
}

function requiresPhysicalUnits(type: unknown): boolean {
  return type === "pack" || type === "rtyh";
}

function normalizeForConsumption(sale: StoredRecord): SaleConsumptionInput {
  if (!(sale.type === "pack" || sale.type === "box" || sale.type === "rtyh" || sale.type === "wheel")
    || !isSafeCount(sale.quantity) || !isSafeCount(sale.packsCount)) {
    throw new HttpError(409, invalidConsumption);
  }
  const singlesItems = Array.isArray(sale.singlesItems)
    ? sale.singlesItems.map((item) => {
      const line = asRecord(item);
      return line ? {
        quantity: line.quantity as number,
        ...(line.singlesPurchaseEntryId == null ? {} : { singlesPurchaseEntryId: line.singlesPurchaseEntryId as number })
      } : { quantity: Number.NaN };
    })
    : undefined;
  return {
    type: clean(sale.type), quantity: sale.quantity, packsCount: sale.packsCount,
    ...(singlesItems ? { singlesItems } : {})
  } as SaleConsumptionInput;
}

// A singles ledger tracks both item-specific capacity and the aggregate capacity
// consumed by unlinked sales. Missing references and unsafe sums fail closed.
class SinglesLedger {
  private readonly capacities = new Map<string, number>();
  private readonly usage = new Map<string, number>([[TOTAL, 0]]);
  private totalCapacity = 0;

  constructor(lot: StoredRecord) {
    const purchases = Array.isArray(lot.singlesPurchases)
      ? lot.singlesPurchases.map(asRecord).filter((entry): entry is StoredRecord => !!entry)
      : [];
    for (const purchase of purchases) {
      const id = clean(purchase.id);
      const numericId = Number(purchase.id);
      const quantity = purchase.quantity ?? 0;
      if (!Number.isSafeInteger(numericId) || numericId <= 0 || !id || !isSafeCount(quantity) || this.capacities.has(id)) {
        throw new HttpError(409, invalidConfiguration);
      }
      this.capacities.set(id, quantity);
      this.totalCapacity = checkedAdd(this.totalCapacity, quantity, invalidConfiguration);
    }
  }

  private purchaseKey(reference: unknown): string {
    const key = clean(reference);
    if (key && !this.capacities.has(key)) throw new HttpError(409, missingPurchase);
    return key;
  }

  private addUsage(key: string, quantity: number): void {
    this.usage.set(key, checkedAdd(this.used(key), quantity));
  }

  private consumeLine(line: StoredRecord | null): number {
    if (!line || !isSafeCount(line.quantity)) throw new HttpError(409, invalidConsumption);
    const key = this.purchaseKey(line.singlesPurchaseEntryId);
    if (key) this.addUsage(key, line.quantity);
    return line.quantity;
  }

  consume(sale: StoredRecord): void {
    const value = normalizeForConsumption(sale);
    const rawLines = Array.isArray(sale.singlesItems) ? sale.singlesItems : [];
    const hasReference = sale.singlesPurchaseEntryId != null
      || rawLines.some(item => asRecord(item)?.singlesPurchaseEntryId != null);
    const wheel = sale.type === "wheel";
    const physical = value.packsCount > 0 || hasReference || rawLines.length > 0;
    if (wheel && !physical) return;

    this.purchaseKey(sale.singlesPurchaseEntryId);
    const requiresUnits = requiresPhysicalUnits(sale.type);
    if (requiresUnits && value.quantity <= 0) {
      throw new HttpError(409, "Pack sales must consume at least one unit.");
    }

    const lines = rawLines.length > 0
      ? rawLines.map(asRecord)
      : [{ singlesPurchaseEntryId: sale.singlesPurchaseEntryId, quantity: sale.quantity }];
    const total = lines.reduce((sum, line) => checkedAdd(sum, this.consumeLine(line)), 0);
    if ((requiresUnits || wheel) && total <= 0) {
      throw new HttpError(409, "Pack sales must consume at least one unit.");
    }
    this.addUsage(TOTAL, total);
  }

  private used(key: string): number {
    return this.usage.get(key) ?? 0;
  }

  private capacity(key: string): number {
    return key === TOTAL ? this.totalCapacity : (this.capacities.get(key) ?? 0);
  }

  private overage(key: string): number {
    return Math.max(0, this.used(key) - this.capacity(key));
  }

  assertTransition(next: SinglesLedger): void {
    const keys = new Set([...this.usage.keys(), ...next.usage.keys()]);
    const wasOversold = [...this.usage.keys()].some(key => this.overage(key) > 0);
    if (wasOversold && [...keys].some(key => next.used(key) > this.used(key))) {
      throw new HttpError(409, "Sale exceeds available singles inventory; edits cannot increase historical inventory consumption.");
    }
    if ([...keys].some(key => next.overage(key) > this.overage(key))) {
      throw new HttpError(409, "Sale exceeds available singles inventory.");
    }
  }
}

type BulkUsage = {
  result: ReturnType<typeof calculateSealedBoxInventory>;
  sealedUsage: number;
  openedPackUsage: number;
};

function calculateBulkUsage(lot: StoredRecord, sales: StoredSales): BulkUsage {
  const packsPerBox = lot.packsPerBox == null || lot.packsPerBox === 0 ? 16 : lot.packsPerBox;
  const boxesPurchased = lot.boxesPurchased ?? 0;
  if (!isSafeCount(packsPerBox) || packsPerBox <= 0
    || !isSafeCount(boxesPurchased) || !Number.isSafeInteger(boxesPurchased * packsPerBox)) {
    throw new HttpError(409, invalidConfiguration);
  }
  const normalized: SaleConsumptionInput[] = [];
  let sealedUsage = 0;
  let openedPackUsage = 0;
  for (const sale of sales.values()) {
    const value = normalizeForConsumption(sale);
    if (requiresPhysicalUnits(value.type) && value.packsCount <= 0) {
      throw new HttpError(409, "Pack sales must consume at least one pack.");
    }
    if (value.type === "box") sealedUsage = checkedAdd(sealedUsage, value.quantity);
    else openedPackUsage = checkedAdd(openedPackUsage, value.packsCount);
    normalized.push(value);
  }
  return {
    result: calculateSealedBoxInventory({ boxesPurchased, packsPerBox }, normalized as never),
    sealedUsage,
    openedPackUsage
  };
}

export function validateSalesTransition(lot: StoredRecord, before: StoredSales, after: StoredSales): void {
  if (lot.lotType === "singles") {
    const previous = new SinglesLedger(lot);
    for (const sale of before.values()) previous.consume(sale);
    const next = new SinglesLedger(lot);
    for (const sale of after.values()) next.consume(sale);
    previous.assertTransition(next);
    return;
  }

  const previous = calculateBulkUsage(lot, before);
  const next = calculateBulkUsage(lot, after);
  if (!next.result.valid && (previous.result.valid || next.result.error !== previous.result.error)) {
    throw new HttpError(409, "Sale exceeds available lot inventory.");
  }
  if (!previous.result.valid
    && (next.sealedUsage > previous.sealedUsage || next.openedPackUsage > previous.openedPackUsage)) {
    throw new HttpError(409, "Sale edits cannot shift historical inventory consumption.");
  }
}
