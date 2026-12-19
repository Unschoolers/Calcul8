import { createHash } from "node:crypto";
import type { ApiConfig } from "../../types";
import { HttpError } from "../../lib/auth";
import { getEffectiveSyncSnapshot } from "../../lib/cosmos/syncSnapshotRepository";
import { validateSalesTransition } from "../../lib/cosmos/saleInventoryPolicy";
import { EntityVersionConflictError, getSaleDocument, listSalesForScope, listWhatnotSalesForOrderItem, upsertSaleDocument, deleteSaleDocument } from "../../lib/cosmos/salesRepository";
import { getWhatnotSaleImportMappingByExternalSaleKeyHash } from "../../lib/cosmos/whatnotRepository";
import { getLiveLine } from "../../lib/cosmos/whatnotLiveRepository";
import { hashWhatnotExternalSaleKey } from "../../lib/whatnot";
import type { LiveAllocation, LiveRecipePart, WhatnotLiveLine } from "./liveTypes";

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const saleId = (line: WhatnotLiveLine, index: number): number => 2 ** 48 + createHash("sha256").update(JSON.stringify([line.scopeKey, line.sellerId, line.orderId, line.itemId, line.allocationAttempt ?? 0, index])).digest().readUIntBE(0, 6);
const marker = (line: WhatnotLiveLine, index: number): string => `live:${createHash("sha256").update(JSON.stringify([line.scopeKey, line.sellerId, line.orderId, line.itemId, line.allocationAttempt ?? 0, index])).digest("hex")}`;
const owned = (sale: unknown, line: WhatnotLiveLine, index: number): boolean => {
  const value = record(sale);
  return !!value && value.externalProvider === "whatnot" && value.externalAccountId === line.sellerId && value.externalOrderId === line.orderId && value.externalOrderItemId === line.itemId && value.externalSaleId === marker(line, index);
};
const lotsFrom = (snapshot: Awaited<ReturnType<typeof getEffectiveSyncSnapshot>>) => (snapshot?.lots ?? []).map(record).filter((lot): lot is Record<string, unknown> => !!lot);
const embedded = (lot: Record<string, unknown>) => (Array.isArray(lot.sales) ? lot.sales : []).map(record).filter((sale): sale is Record<string, unknown> => !!sale);

type Snapshot = Awaited<ReturnType<typeof getEffectiveSyncSnapshot>>;
/** Entity records, including tombstones, take precedence over stale snapshot copies. */
async function currentSales(config: ApiConfig, scopeKey: string, snapshot: Snapshot, lot: Record<string, unknown>, entities: Awaited<ReturnType<typeof listSalesForScope>>): Promise<Map<string, Record<string, unknown>>> {
  const lotId = String(lot.id);
  const merged = new Map<string, Record<string, unknown>>();
  const snapshotSales = snapshot?.salesByLot?.[lotId] ?? [];
  for (const sale of [...embedded(lot), ...snapshotSales.map(record).filter((value): value is Record<string, unknown> => !!value)]) {
    const id = String(sale.id ?? "");
    if (!id) throw new HttpError(409, "Snapshot contains a sale without an ID.");
    merged.set(id, sale);
  }
  const active = new Map(entities.filter(doc => String(doc.lotId) === lotId).map(doc => [String(doc.saleId), doc]));
  for (const id of merged.keys()) {
    const doc = active.get(id) ?? await getSaleDocument(config, scopeKey, lotId, id);
    if (doc?.deletedAt) merged.delete(id);
    else if (doc) {
      const value = record(doc.sale);
      if (!value) throw new HttpError(409, "Invalid sale record.");
      merged.set(id, value);
    }
  }
  for (const [id, doc] of active) {
    const value = record(doc.sale);
    if (!value) throw new HttpError(409, "Invalid sale record.");
    merged.set(id, value);
  }
  return merged;
}

function payload(line: WhatnotLiveLine, allocation: LiveAllocation, index: number, lot: Record<string, unknown>): Record<string, unknown> {
  const isSingle = allocation.kind === "single";
  const packs = allocation.kind === "box" ? allocation.quantity * (Number(lot.packsPerBox) || 16) : allocation.quantity;
  if (!Number.isSafeInteger(packs)) throw new HttpError(400, "Invalid allocation quantity.");
  return { id: allocation.saleId, type: isSingle ? "pack" : allocation.kind, quantity: allocation.quantity, packsCount: packs,
    price: isSingle ? allocation.revenueCents / 100 : allocation.revenueCents / 100 / allocation.quantity,
    ...(isSingle ? { priceIsTotal: true, singlesPurchaseEntryId: allocation.singlesPurchaseEntryId } : {}),
    buyerShipping: 0, date: line.createdAt.slice(0, 10), externalProvider: "whatnot", externalAccountId: line.sellerId,
    externalOrderId: line.orderId, externalOrderItemId: line.itemId, externalSaleId: marker(line, index), memo: line.title };
}

function validateSelection(selection: LiveRecipePart[]): number {
  let total = 0;
  for (const part of selection) {
    if (!part || !String(part.lotId ?? "").trim() || !["box", "pack", "single"].includes(part.kind) || !Number.isSafeInteger(part.quantity) || part.quantity <= 0 || (part.kind === "single" && (!Number.isSafeInteger(part.singlesPurchaseEntryId) || Number(part.singlesPurchaseEntryId) <= 0))) throw new HttpError(400, "Invalid allocation selection.");
    total += part.quantity;
    if (!Number.isSafeInteger(total)) throw new HttpError(400, "Invalid allocation quantity.");
  }
  return total;
}

function allocateRevenue(line: WhatnotLiveLine, selection: LiveRecipePart[], revenueCents?: number[]): number[] {
  if (!Array.isArray(selection) || !selection.length || !Number.isSafeInteger(line.totalCents) || line.totalCents < 0) throw new HttpError(400, "Invalid allocation plan.");
  const total = validateSelection(selection);
  if (revenueCents && (revenueCents.length !== selection.length || revenueCents.some(c => !Number.isSafeInteger(c) || c < 0) || revenueCents.reduce((a,b) => a+b, 0) !== line.totalCents)) throw new HttpError(400, "Allocation revenue must equal the line total.");
  const portions = revenueCents ?? selection.map(part => Number(BigInt(line.totalCents) * BigInt(part.quantity) / BigInt(total)));
  let remaining = line.totalCents - portions.reduce((a,b) => a+b, 0);
  for (let i = 0; remaining > 0; i++, remaining--) portions[i]++;
  return portions;
}

async function validateAllocationStock(config: ApiConfig, line: WhatnotLiveLine, allocations: LiveAllocation[]): Promise<void> {
  const snapshot = await getEffectiveSyncSnapshot(config, line.scopeKey);
  const lots = lotsFrom(snapshot);
  const entities = await listSalesForScope(config, line.scopeKey, [...new Set(allocations.map(part => part.lotId))]);
  const byLot = new Map<string, Map<string, Record<string, unknown>>>();
  for (const allocation of allocations) {
    const lot = lots.find(item => String(item.id) === allocation.lotId);
    if (!lot || (lot.lotType === "singles") !== (allocation.kind === "single")) throw new HttpError(400, "Allocation lot or type is invalid.");
    if (String(lot.sellingCurrency ?? "CAD").toUpperCase() !== line.currency.toUpperCase()) throw new HttpError(409, "Allocation currency does not match the lot selling currency.");
    if (!byLot.has(allocation.lotId)) {
      const sales = await currentSales(config, line.scopeKey, snapshot, lot, entities);
      byLot.set(allocation.lotId, sales);
    }
    const before = byLot.get(allocation.lotId)!;
    if (before.has(String(allocation.saleId)) || await getSaleDocument(config, line.scopeKey, allocation.lotId, String(allocation.saleId))) throw new HttpError(409, "Allocation sale ID collision.");
    const after = new Map(before);
    after.set(String(allocation.saleId), payload(line, allocation, allocations.indexOf(allocation), lot));
    validateSalesTransition(lot, before, after);
    byLot.set(allocation.lotId, after);
  }
}

/** The default divides cents proportionally by quantity, assigning remainder cents in selection order. */
export async function buildLiveAllocations(config: ApiConfig, line: WhatnotLiveLine, selection: LiveRecipePart[], revenueCents?: number[]): Promise<LiveAllocation[]> {
  const portions = allocateRevenue(line, selection, revenueCents);
  const allocations = selection.map((part, index) => ({ ...part, lotId: String(part.lotId).trim(), revenueCents: portions[index], saleId: saleId(line, index) }));
  await validateAllocationStock(config, line, allocations);
  return allocations;
}

function legacySnapshotCandidates(snapshot: Snapshot, matches: (sale: Record<string, unknown>) => boolean): Map<string, { lotId: string; sale: Record<string, unknown> }> {
  const candidates = new Map<string, { lotId: string; sale: Record<string, unknown> }>();
  for (const lot of lotsFrom(snapshot)) {
    const lotId = String(lot.id);
    for (const sale of [...embedded(lot), ...(snapshot?.salesByLot?.[lotId] ?? []).map(record).filter((value): value is Record<string, unknown> => !!value)]) {
      if (!matches(sale)) continue;
      const id = String(sale.id ?? "");
      if (!id) throw new HttpError(409, "Snapshot contains a sale without an ID.");
      candidates.set(JSON.stringify([lotId, id]), { lotId, sale });
    }
  }
  return candidates;
}

/** Legacy imports must be reviewed instead of creating a second sale. */
export async function hasLegacyWhatnotSale(config: ApiConfig, line: WhatnotLiveLine): Promise<boolean> {
  if (await getWhatnotSaleImportMappingByExternalSaleKeyHash(config, line.scopeKey, hashWhatnotExternalSaleKey(line.sellerId, line.orderId, line.itemId))) return true;
  const snapshot = await getEffectiveSyncSnapshot(config, line.scopeKey);
  const docs = await listWhatnotSalesForOrderItem(config, line.scopeKey, line.orderId, line.itemId);
  const matches = (sale: Record<string, unknown>): boolean => {
    const direct = sale.externalProvider === "whatnot" && sale.externalOrderId === line.orderId && sale.externalOrderItemId === line.itemId;
    return direct || (Array.isArray(sale.externalTransactionRefs) && sale.externalTransactionRefs.some(ref => {
      const value = record(ref);
      return !!value && value.provider === "whatnot" && value.orderId === line.orderId && value.orderItemId === line.itemId;
    }));
  };
  const isLegacy = (sale: Record<string, unknown>) => matches(sale) && !line.allocations.some((allocation, index) => (void allocation, owned(sale, line, index)));
  if (docs.some(doc => { const sale = record(doc.sale); return !!sale && isLegacy(sale); })) return true;
  const candidates = legacySnapshotCandidates(snapshot, matches);
  for (const { lotId, sale } of candidates.values()) {
    const entity = await getSaleDocument(config, line.scopeKey, lotId, String(sale.id));
    if (entity?.deletedAt) continue;
    const effective = entity ? record(entity.sale) : sale;
    if (!effective) throw new HttpError(409, "Invalid sale record.");
    if (isLegacy(effective)) return true;
  }
  return false;
}

async function loadLine(config: ApiConfig, line: WhatnotLiveLine): Promise<WhatnotLiveLine> {
  const current = await getLiveLine(config, line.scopeKey, line.sellerId, line.orderId, line.itemId);
  if (!current) throw new Error("Whatnot live line was not persisted.");
  return current;
}

async function readAllocationState(config: ApiConfig, line: WhatnotLiveLine, snapshot: Snapshot, index: number) {
  const allocation = line.allocations[index];
  if (allocation.saleId !== saleId(line, index)) throw new Error("Invalid allocation sale ID.");
  const existing = await getSaleDocument(config, line.scopeKey, allocation.lotId, String(allocation.saleId));
  const lot = lotsFrom(snapshot).find(item => String(item.id) === allocation.lotId);
  const snapshotSale = lot && [...embedded(lot), ...(snapshot?.salesByLot?.[allocation.lotId] ?? []).map(record).filter((value): value is Record<string, unknown> => !!value)].find(sale => String(sale.id) === String(allocation.saleId));
  const embeddedSale = existing ? undefined : snapshotSale;
  if ((existing && !owned(existing.sale, line, index)) || (embeddedSale && !owned(embeddedSale, line, index))) throw new HttpError(409, "Allocation sale ID collision.");
  return { allocation, existing, lot, embeddedSale };
}

async function projectAllocation(config: ApiConfig, line: WhatnotLiveLine, snapshot: Snapshot, index: number): Promise<void> {
  const { allocation, existing, lot, embeddedSale } = await readAllocationState(config, line, snapshot, index);
  const identity = { scopeKey: line.scopeKey, lotId: allocation.lotId, saleId: String(allocation.saleId), updatedBy: "whatnot:live" };
  if (line.status === "cancelled" || line.rollback === true) {
    if (!existing?.deletedAt) await deleteSaleDocument(config, { ...identity, mutationId: `${marker(line, index)}:cancel`, baseVersion: existing?.version ?? 0, missingSaleTombstone: payload(line, allocation, index, lot ?? {}) });
    return;
  }
  if (existing?.deletedAt) throw new HttpError(409, "Cancelled allocation cannot be applied again.");
  if (existing) return;
  if (!lot) throw new HttpError(409, "Allocation lot no longer exists.");
  if (String(lot.sellingCurrency ?? "CAD").toUpperCase() !== line.currency.toUpperCase()) throw new HttpError(409, "Allocation currency does not match the lot selling currency.");
  if (embeddedSale) throw new HttpError(409, "Owned snapshot sale requires manual review.");
  await upsertSaleDocument(config, { ...identity, sale: payload(line, allocation, index, lot), mutationId: `${marker(line, index)}:apply`, baseVersion: 0 });
}

async function projectPlan(config: ApiConfig, line: WhatnotLiveLine, current: WhatnotLiveLine, snapshot: Snapshot): Promise<boolean> {
  let changed = false;
    for (let index = 0; index < current.allocations.length; index++) {
      if ((await loadLine(config, line)).version !== current.version) { changed = true; break; }
      try {
        await projectAllocation(config, current, snapshot, index);
      } catch (error) {
        if (!(error instanceof EntityVersionConflictError)) throw error;
        changed = true;
        break;
      }
    }
  return changed;
}

/** Reread the durable plan between writes and restart on a concurrent mutation. */
export async function projectLiveAllocations(config: ApiConfig, line: WhatnotLiveLine): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await loadLine(config, line);
    if (current.status !== "applying" && current.status !== "cancelled") return;
    const snapshot = await getEffectiveSyncSnapshot(config, current.scopeKey);
    const changed = await projectPlan(config, line, current, snapshot);
    const latest = await getLiveLine(config, line.scopeKey, line.sellerId, line.orderId, line.itemId);
    if (!changed && latest && latest.version === current.version) return;
  }
  throw new Error("Whatnot live line changed during projection; retry.");
}
