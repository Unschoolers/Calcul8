import type { Container } from "@azure/cosmos";
import { createHash } from "node:crypto";
import type { ApiConfig, SaleDocument, SyncMetaDocument, SyncPresetDocument } from "../../types";
import { HttpError } from "../auth";
import { validateSalesTransition } from "./saleInventoryPolicy";
import { assertSuccessfulCosmosBatch, CosmosBatchConflictError } from "./batchResponse";
import { getContainers, isConflictError, isNotFoundError, isPreconditionFailedError, withCosmosRetry } from "./core";
import { saleDocumentId, syncMetaId } from "./ids";
import { loadCoherentSyncSnapshotInputs, SyncSnapshotConflictError } from "./syncSnapshotRepository.shared";

const MAX_GUARD_ACQUIRE_ATTEMPTS = 5;
const MAX_TRANSACTION_ATTEMPTS = 4;
const TRUSTED_EXTERNAL_PROVIDERS = new Set(["shopify", "whatnot"]);

export class EntityVersionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntityVersionConflictError";
  }
}

export interface InventorySaleMutationInput {
  scopeKey: string;
  lotId: string;
  saleId: string;
  updatedBy: string;
  mutationId: string;
  baseVersion?: number;
  trustedExternal?: boolean;
  /** Server-only cancellation fence for an owned Whatnot live sale. */
  missingSaleTombstone?: unknown;
}

export interface UpsertInventorySaleInput extends InventorySaleMutationInput {
  sale: unknown;
}

interface InventoryGuardDocument {
  id: string;
  docType: "sales_inventory_guard";
  userId: string;
  lotId: string;
  version: number;
  updatedAt: string;
  _etag?: string;
}

interface SaleMutationDocument {
  id: string;
  docType: "sale_mutation";
  userId: string;
  scopeKey: string;
  lotId: string;
  saleId: string;
  mutationId: string;
  mutationFingerprint: string;
  saleDocumentId: string;
  committedVersion: number;
  createdAt: string;
}

interface CapturedLotState {
  meta: SyncMetaDocument | null;
  metaEtag: string;
  metaOperationDocument: SyncMetaDocument;
  lot: Record<string, unknown> | null;
  embeddedSales: Record<string, unknown>[];
  entitySales: SaleDocument[];
}

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function readEtag(value: unknown): string {
  return value && typeof value === "object" ? clean((value as { _etag?: unknown })._etag) : "";
}

function guardId(scopeKey: string, lotId: string): string {
  return `sales_inventory_guard:${scopeKey}:${lotId}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function normalizedSaleId(value: unknown): string {
  return clean(value);
}

function saleRecordId(value: unknown): string {
  return normalizedSaleId(asRecord(value)?.id);
}

function isValidInventoryGuard(resource: InventoryGuardDocument | undefined, scopeKey: string, lotId: string): resource is InventoryGuardDocument {
  return resource?.docType === "sales_inventory_guard" && resource.userId === scopeKey && resource.lotId === lotId
    && Number.isSafeInteger(resource.version) && resource.version > 0 && !!readEtag(resource);
}

async function createInventoryGuard(container: Container, document: InventoryGuardDocument): Promise<InventoryGuardDocument | undefined> {
  try {
    const { resource } = await withCosmosRetry(() => container.items.create<InventoryGuardDocument>(document));
    return resource;
  } catch (error) {
    if (!(isConflictError(error) || isPreconditionFailedError(error))) throw error;
    return undefined;
  }
}

async function ensureGuard(container: Container, scopeKey: string, lotId: string): Promise<InventoryGuardDocument> {
  const id = guardId(scopeKey, lotId);
  for (let attempt = 0; attempt < MAX_GUARD_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      const { resource } = await withCosmosRetry(() => container.item(id, scopeKey).read<InventoryGuardDocument>());
      if (isValidInventoryGuard(resource, scopeKey, lotId)) return resource;
      if (resource) throw new Error("Invalid sales inventory guard document.");
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }

    const document: InventoryGuardDocument = {
      id,
      docType: "sales_inventory_guard",
      userId: scopeKey,
      lotId,
      version: 1,
      updatedAt: new Date().toISOString()
    };
    const created = await createInventoryGuard(container, document);
    if (created) return created;
  }
  throw new EntityVersionConflictError("Sale inventory changed during concurrent updates. Retry the sale.");
}

async function readEntitySales(container: Container, scopeKey: string, lotId: string): Promise<SaleDocument[]> {
  const iterator = container.items.query<SaleDocument>({
    query: `SELECT * FROM c WHERE c.userId = @scopeKey AND c.docType = @docType AND c.lotId = @lotId`,
    parameters: [
      { name: "@scopeKey", value: scopeKey },
      { name: "@docType", value: "sale" },
      { name: "@lotId", value: lotId }
    ]
  }, { partitionKey: scopeKey });
  const { resources } = await withCosmosRetry(() => iterator.fetchAll());
  return (resources ?? []).filter((resource) => resource?.docType === "sale" && resource.lotId === lotId);
}

async function captureLotState(container: Container, scopeKey: string, lotId: string): Promise<CapturedLotState> {
  let meta: SyncMetaDocument | null;
  let currentPresets: SyncPresetDocument[];
  try {
    ({ metaDocument: meta, presetDocuments: currentPresets } = await loadCoherentSyncSnapshotInputs(container, scopeKey));
  } catch (error) {
    if (error instanceof SyncSnapshotConflictError || (error as { name?: unknown })?.name === "SyncSnapshotConflictError") {
      throw new EntityVersionConflictError("Sync data changed during sale validation. Retry the sale.");
    }
    throw error;
  }
  const entitySales = await readEntitySales(container, scopeKey, lotId);
  const lots = currentPresets.map((document) => document.preset);
  const lot = lots.map(asRecord).find((candidate) => candidate && clean(candidate.id) === lotId) ?? null;
  const embeddedSales = meta?.salesMode === "entity"
    ? []
    : currentPresets
      .filter((document) => document.presetId === lotId)
      .flatMap((document) => Array.isArray(document.sales) ? document.sales.map(asRecord).filter((sale): sale is Record<string, unknown> => !!sale) : []);
  const metaEtag = readEtag(meta);
  if (meta && !metaEtag) throw new EntityVersionConflictError("Sync data changed during sale validation. Retry the sale.");
  const metaOperationDocument: SyncMetaDocument = meta
    ? Object.fromEntries(Object.entries(meta).filter(([key]) => !key.startsWith("_"))) as SyncMetaDocument
    : {
      id: syncMetaId(scopeKey), docType: "sync_meta", userId: scopeKey, version: 0,
      updatedAt: new Date().toISOString(), wheelConfigs: [], activeWheelConfigId: null
    };
  return { meta, metaEtag, metaOperationDocument, lot, embeddedSales, entitySales };
}

function currentSales(state: CapturedLotState): Map<string, Record<string, unknown>> {
  const sales = new Map<string, Record<string, unknown>>();
  for (const sale of state.embeddedSales) {
    const id = saleRecordId(sale);
    if (id) sales.set(id, sale);
  }
  for (const document of state.entitySales) {
    if (document.deletedAt) sales.delete(document.saleId);
    else {
      const sale = asRecord(document.sale);
      if (sale) sales.set(document.saleId, sale);
    }
  }
  return sales;
}

function isTrustedExternalSale(enabled: boolean | undefined, sale: unknown): boolean {
  if (!enabled) return false;
  const provider = clean(asRecord(sale)?.externalProvider).toLowerCase();
  if (!TRUSTED_EXTERNAL_PROVIDERS.has(provider)) {
    throw new Error("Trusted inventory bypass is reserved for server-created Shopify and Whatnot sales.");
  }
  return true;
}

function assertSaleVersion(existing: SaleDocument | null, input: InventorySaleMutationInput, baseline?: Record<string, unknown> | null): void {
  const currentVersion = existing?.version ?? (Number(baseline?.version) || 0);
  const requested = input.baseVersion;
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0 || currentVersion >= Number.MAX_SAFE_INTEGER) {
    throw new EntityVersionConflictError("Sale changed since it was last loaded.");
  }
  const expectedVersion = requested ?? 0;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion !== currentVersion) {
    throw new EntityVersionConflictError("Sale changed since it was last loaded.");
  }
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function mutationFingerprint(input: InventorySaleMutationInput, sale: unknown, remove: boolean): string {
  const canonical = canonicalJson({
    operation: remove ? "delete" : "upsert",
    scopeKey: clean(input.scopeKey),
    lotId: clean(input.lotId),
    saleId: clean(input.saleId),
    baseVersion: input.baseVersion ?? null,
    payload: remove ? (input.missingSaleTombstone ?? null) : sale
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function saleMutationDocumentId(scopeKey: string, mutationId: string): string {
  const hash = createHash("sha256").update(clean(mutationId)).digest("hex");
  return `sale_mutation:${scopeKey}:${hash}`;
}

async function readSaleMutation(
  container: Container,
  scopeKey: string,
  mutationId: string
): Promise<SaleMutationDocument | null> {
  try {
    const { resource } = await withCosmosRetry(() => container.item(saleMutationDocumentId(scopeKey, mutationId), scopeKey).read<SaleMutationDocument>());
    return resource?.docType === "sale_mutation" ? resource : null;
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

async function readMutationReplay(
  container: Container,
  scopeKey: string,
  input: InventorySaleMutationInput,
  fingerprint: string
): Promise<SaleDocument | null> {
  const record = await readSaleMutation(container, scopeKey, input.mutationId);
  if (!record) return null;
  if (record.scopeKey !== scopeKey || record.mutationId !== clean(input.mutationId) || record.mutationFingerprint !== fingerprint) {
    throw new EntityVersionConflictError("Sale mutation ID was reused for a different request.");
  }
  let current: SaleDocument | null;
  try {
    const { resource } = await withCosmosRetry(() => container.item(record.saleDocumentId, scopeKey).read<SaleDocument>());
    current = resource?.docType === "sale" ? resource : null;
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    current = null;
  }
  if (!current
    || current.mutationId !== record.mutationId
    || current.mutationFingerprint !== record.mutationFingerprint
    || current.version !== record.committedVersion) {
    throw new EntityVersionConflictError("Sale changed after this mutation was committed.");
  }
  return current;
}

function buildSaleMutationOperation(
  input: InventorySaleMutationInput,
  document: SaleDocument,
  fingerprint: string
) {
  const scopeKey = clean(input.scopeKey);
  const mutationId = clean(input.mutationId);
  const record: SaleMutationDocument = {
    id: saleMutationDocumentId(scopeKey, mutationId),
    docType: "sale_mutation",
    userId: scopeKey,
    scopeKey,
    lotId: clean(input.lotId),
    saleId: clean(input.saleId),
    mutationId,
    mutationFingerprint: fingerprint,
    saleDocumentId: document.id,
    committedVersion: document.version,
    createdAt: new Date().toISOString()
  };
  return { operationType: "Create", resourceBody: record as never };
}

type SaleMutation = { kind: "delete" } | { kind: "upsert"; sale: unknown };

type MutationRequest = {
  input: InventorySaleMutationInput;
  scopeKey: string;
  lotId: string;
  saleId: string;
  fingerprint: string;
  mutation: SaleMutation;
};

function createMutationRequest(input: InventorySaleMutationInput, mutation: SaleMutation): MutationRequest {
  const scopeKey = clean(input.scopeKey);
  const lotId = clean(input.lotId);
  const saleId = clean(input.saleId);
  if (!scopeKey || !lotId || !saleId) throw new HttpError(400, "Sale identifiers are required.");
  const payload = mutation.kind === "upsert" ? mutation.sale : undefined;
  return { input, scopeKey, lotId, saleId, mutation, fingerprint: mutationFingerprint(input, payload, mutation.kind === "delete") };
}

function buildSaleDocument(request: MutationRequest, sale: unknown, existing: SaleDocument | null, baseline: Record<string, unknown> | null): SaleDocument {
  const { scopeKey, lotId, saleId, input, fingerprint, mutation } = request;
  const now = new Date().toISOString();
  const existingVersion = existing?.version ?? (Number(baseline?.version) || 0);
  return {
    id: saleDocumentId(scopeKey, lotId, saleId), docType: "sale", userId: scopeKey, scopeKey, lotId, saleId,
    sale, version: existingVersion + 1, createdAt: existing?.createdAt ?? (clean(baseline?.createdAt) || now),
    updatedAt: now, updatedBy: clean(input.updatedBy), mutationId: clean(input.mutationId), mutationFingerprint: fingerprint,
    deletedAt: mutation.kind === "delete" ? now : null
  };
}

type SaleWritePlan = { document: SaleDocument; existing: SaleDocument | null };

function validateCancellationFence(input: InventorySaleMutationInput, saleId: string, existing: SaleDocument | null, baseline: Record<string, unknown> | null): void {
  if (input.missingSaleTombstone !== undefined) {
    const fence = asRecord(input.missingSaleTombstone);
    const keys = ["externalAccountId", "externalOrderId", "externalOrderItemId", "externalSaleId"];
    if (!fence || fence.externalProvider !== "whatnot" || clean(fence.id) !== saleId || keys.some(key => !clean(fence[key])) || !clean(fence.externalSaleId).startsWith("live:")) {
      throw new HttpError(400, "Invalid Whatnot live cancellation fence.");
    }
    const original = asRecord(existing?.sale ?? baseline);
    if (original && (original.externalProvider !== "whatnot" || keys.some(key => original[key] !== fence[key]))) {
      throw new HttpError(409, "Sale does not belong to the Whatnot live allocation.");
    }
  }
}

// Plan a mutation against one coherent snapshot. The same transition validation
// and document construction apply to either operation; retries rebuild the plan.
function planSaleWrite(request: MutationRequest, captured: CapturedLotState): SaleWritePlan | null {
  const { saleId, mutation, input } = request;
  const existing = captured.entitySales.find(document => document.saleId === saleId) ?? null;
  if (!captured.lot) throw new HttpError(404, "Lot was not found.");
  const before = currentSales(captured);
  const baseline = before.get(saleId) ?? null;
  if (mutation.kind === "delete") validateCancellationFence(input, saleId, existing, baseline);
  if (mutation.kind === "delete" && !existing && !baseline && input.missingSaleTombstone === undefined) return null;
  assertSaleVersion(existing, input, baseline);
  if (mutation.kind === "delete" && existing?.deletedAt) return null;

  const next = new Map(before);
  let source: unknown;
  if (mutation.kind === "delete") {
    source = existing?.sale ?? baseline ?? input.missingSaleTombstone;
    next.delete(saleId);
  } else {
    source = mutation.sale;
    const record = asRecord(source);
    if (!record) throw new HttpError(400, "Sale must be an object.");
    next.set(saleId, record);
  }
  if (!isTrustedExternalSale(input.trustedExternal, source)) {
    validateSalesTransition(captured.lot, before, next);
  }
  return { document: buildSaleDocument(request, source, existing, baseline), existing };
}

function buildSaleOperation(plan: SaleWritePlan) {
  const { existing, document } = plan;
  const etag = readEtag(existing);
  if (existing && !etag) throw new EntityVersionConflictError("Sale changed since it was last loaded.");
  return existing
    ? { operationType: "Replace", id: document.id, resourceBody: document as never, ifMatch: etag }
    : { operationType: "Create", resourceBody: document as never };
}

function buildMetaOperation(captured: CapturedLotState) {
  if (captured.meta) return { operationType: "Replace", id: captured.metaOperationDocument.id, resourceBody: captured.metaOperationDocument as never, ifMatch: captured.metaEtag };
  return { operationType: "Create", resourceBody: captured.metaOperationDocument as never };
}

function buildGuardOperation(guard: InventoryGuardDocument, scopeKey: string, lotId: string) {
  const etag = readEtag(guard);
  if (!etag) throw new EntityVersionConflictError("Sale inventory changed during concurrent updates. Retry the sale.");
  const guardBody = { ...guard };
  delete guardBody._etag;
  return {
    operationType: "Replace", id: guard.id, ifMatch: etag,
    resourceBody: { ...guardBody, userId: scopeKey, lotId, version: guard.version + 1, updatedAt: new Date().toISOString() } as never
  };
}

function isRetryableBatchConflict(error: unknown): boolean {
  return error instanceof CosmosBatchConflictError || isConflictError(error) || isPreconditionFailedError(error);
}

async function mutateSale(config: ApiConfig, input: InventorySaleMutationInput, mutation: SaleMutation): Promise<SaleDocument | null> {
  const request = createMutationRequest(input, mutation);
  const { scopeKey, lotId, fingerprint } = request;
  const { syncSnapshots: container } = getContainers(config);
  // Acquire the guard before any authoritative inventory reads.
  let guard = await ensureGuard(container, scopeKey, lotId);
  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    const replay = await readMutationReplay(container, scopeKey, input, fingerprint);
    if (replay) return replay;
    const captured = await captureLotState(container, scopeKey, lotId);
    const plan = planSaleWrite(request, captured);
    if (!plan) return null;
    const operations = [
      buildGuardOperation(guard, scopeKey, lotId),
      buildSaleOperation(plan),
      buildSaleMutationOperation(input, plan.document, fingerprint),
      buildMetaOperation(captured)
    ];
    try {
      const response = await withCosmosRetry(() => container.items.batch(operations as never, scopeKey));
      assertSuccessfulCosmosBatch(response, operations.length);
      return plan.document;
    } catch (error) {
      if (!isRetryableBatchConflict(error)) throw error;
      if (attempt + 1 >= MAX_TRANSACTION_ATTEMPTS) break;
      guard = await ensureGuard(container, scopeKey, lotId);
      // Each retry rereads every authoritative document and rebuilds the plan.
    }
  }
  throw new EntityVersionConflictError("Sale inventory changed during concurrent updates. Retry the sale.");
}

export async function upsertInventorySale(config: ApiConfig, input: UpsertInventorySaleInput): Promise<SaleDocument> {
  const document = await mutateSale(config, input, { kind: "upsert", sale: input.sale });
  if (!document) throw new Error("Sale upsert failed.");
  return document;
}

export async function deleteInventorySale(config: ApiConfig, input: InventorySaleMutationInput): Promise<SaleDocument | null> {
  return mutateSale(config, input, { kind: "delete" });
}
