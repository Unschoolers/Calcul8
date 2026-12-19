<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { getSaleSinglesLines } from "../../../domain/calculations.ts";
import { calculateSealedBoxInventory } from "../../../domain/box-inventory.ts";
import AppDialogShell from "../../ui/AppDialogShell.vue";
import { useShellPorts } from "../../shell/shellPorts.ts";
import { fetchWhatnotJson } from "../../../app-core/methods/ui/whatnot/whatnot-http.ts";

interface Line { sellerId: string; orderId: string; itemId: string; title: string; sku?: string; quantity: number; totalCents: number; currency: string; createdAt: string; status: "pending" | "applying" | "applied" | "cancelled" | "ignored"; version: number; error?: string }
interface Allocation { lotId: number | null; kind: "box" | "pack" | "single"; quantity: number; singlesPurchaseEntryId: number | null; revenue: string }
const app = useShellPorts();
const open = ref(false);
const enabled = ref(false);
const lines = ref<Line[]>([]);
const selected = ref<Line | null>(null);
const allocations = ref<Allocation[]>([]);
const remember = ref(false);
const customRevenue = ref(false);
const busy = ref(false);
let generation = 0;
let refreshSequence = 0;
let refreshInFlight = false;
let lastRevision: string | null | undefined;
const loadError = ref("");
const resolutionError = ref("");
let timer: ReturnType<typeof setInterval> | undefined;
function isLine(value: unknown): value is Line {
  if (!value || typeof value !== "object") return false;
  const line = value as Record<string, unknown>;
  return [line.sellerId, line.orderId, line.itemId, line.title, line.currency, line.createdAt].every(v => typeof v === "string")
    && Number.isSafeInteger(line.quantity) && Number(line.quantity) > 0 && Number.isSafeInteger(line.totalCents) && Number(line.totalCents) >= 0
    && Number.isSafeInteger(line.version) && ["pending", "applying", "applied", "cancelled", "ignored"].includes(String(line.status));
}
const pending = computed(() => lines.value.filter(line => line.status === "pending" || line.status === "applying"));
const scopeBody = () => app.activeScopeType === "workspace" && app.activeWorkspaceId ? { workspaceId: app.activeWorkspaceId } : {};
const blank = (): Allocation => ({ lotId: null, kind: "pack", quantity: 1, singlesPurchaseEntryId: null, revenue: "" });
const cents = (value: string) => /^\d+(?:[.,]\d{1,2})?$/.test(value.trim()) ? Math.round(Number(value.replace(",", ".")) * 100) : NaN;
const valid = computed(() => selected.value && allocations.value.length > 0 && allocations.value.every(a => a.lotId && Number.isInteger(Number(a.quantity)) && Number(a.quantity) > 0 && (a.kind !== "single" || a.singlesPurchaseEntryId)) && (!customRevenue.value || (allocations.value.every(a => Number.isSafeInteger(cents(a.revenue))) && allocations.value.reduce((sum, a) => sum + cents(a.revenue), 0) === selected.value.totalCents)));
async function sync(current: number): Promise<boolean> {
  const outcome = await app.pullCloudSync(false, { isRequestCurrent: () => generation === current });
  if (generation !== current) return false;
  if (outcome.kind === "confirmed") return true;
  if (outcome.kind === "failure" || outcome.kind === "conflict") loadError.value = app.t("whatnotLiveSyncError");
  return false;
}
function isReviewResponse(value: unknown): value is { enabled: boolean; lines: Line[]; revision?: string | null } {
  if (!value || typeof value !== "object") return false;
  const body = value as { enabled?: unknown; lines?: unknown; revision?: unknown };
  return typeof body.enabled === "boolean" && Array.isArray(body.lines) && body.lines.every(isLine)
    && (body.revision == null || typeof body.revision === "string");
}
function sameLine(left: Line, right: Line): boolean {
  return left.sellerId === right.sellerId && left.orderId === right.orderId && left.itemId === right.itemId;
}
function canRefresh(): boolean {
  return Boolean(app.googleProfileEmail && app.whatnotConnectionSummary?.connected && !document.hidden && !refreshInFlight);
}
async function refresh() {
  if (!canRefresh()) return;
  refreshInFlight = true;
  const current = generation;
  const sequence = ++refreshSequence;
  const requestApp = { activeScopeType: app.activeScopeType, activeWorkspaceId: app.activeWorkspaceId, googleAuthEpoch: app.googleAuthEpoch, hasProAccess: app.hasProAccess, notify: (message: string) => { if (generation === current) loadError.value = message; } };
  try {
    const result = await fetchWhatnotJson(requestApp, "/integrations/whatnot/live/review", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(scopeBody()) }, "Failed to load live Whatnot sales.", { expireAuthOn401: false, retryUnsafeMethods: true });
    if (current !== generation || sequence !== refreshSequence || !result.ok) return;
    const body = result.body;
    if (!isReviewResponse(body)) {
      loadError.value = app.t("whatnotLiveInvalidResponse");
      return;
    }
    loadError.value = "";
    enabled.value = body.enabled;
    lines.value = body.lines;
    const selectedLine = selected.value;
    if (selectedLine && !lines.value.some(line => sameLine(line, selectedLine) && line.version === selectedLine.version && line.status === "pending")) selected.value = null;
    const revision = body.revision ?? null;
    if (body.enabled && lastRevision !== revision) {
      const synced = await sync(current);
      if (current === generation && synced) lastRevision = revision;
    }
  } catch (error) { if (current === generation && sequence === refreshSequence) loadError.value = String(error); }
  finally { if (current === generation) refreshInFlight = false; }
}
function inventoryOptions(lotId: number | null) {
  const lot = app.lots.find(l => l.id === lotId);
  if (!lot) return [];
  const sales = app.currentLotId === lot.id ? app.sales : app.loadSalesForLotId(lot.id);
  return (lot.singlesPurchases || []).map(entry => {
    const sold = sales.flatMap(sale => getSaleSinglesLines(sale)).filter(line => line.singlesPurchaseEntryId === entry.id).reduce((sum, line) => sum + line.quantity, 0);
    return { value: entry.id, title: `${entry.item} · ${app.t("whatnotLiveStock", { count: Math.max(0, entry.quantity - sold) })}` };
  });
}
function stock(allocation: Allocation): string {
  const lot = app.lots.find(l => l.id === allocation.lotId);
  if (!lot || lot.lotType === "singles") return "";
  const sales = app.currentLotId === lot.id ? app.sales : app.loadSalesForLotId(lot.id);
  const inventory = calculateSealedBoxInventory(lot, sales);
  return inventory.valid ? app.t("whatnotLiveStockSummary", { boxes: inventory.sealedBoxes, packs: inventory.loosePacks }) : "";
}
function select(line: Line) { if (busy.value) return; selected.value = line; allocations.value = [{ ...blank(), quantity: line.quantity }]; resolutionError.value = ""; remember.value = false; customRevenue.value = false; }
function buildResolutionRequest(line: Line, retryLine?: Line) {
  const selection = retryLine ? [] : allocations.value.map(a => ({ lotId: String(a.lotId), kind: a.kind, quantity: Number(a.quantity), ...(a.kind === "single" ? { singlesPurchaseEntryId: Number(a.singlesPurchaseEntryId) } : {}) }));
  return { ...scopeBody(), sellerId: line.sellerId, orderId: line.orderId, itemId: line.itemId, version: line.version, selection, ...(!retryLine && customRevenue.value ? { revenueCents: allocations.value.map(a => cents(a.revenue)) } : {}), remember: retryLine ? false : remember.value };
}
function applyResolutionResult(body: unknown, line: Line): boolean {
  const responseLine = (body as { line?: unknown } | null)?.line;
  if (!isLine(responseLine) || !sameLine(responseLine, line)) {
    resolutionError.value = app.t("whatnotLiveInvalidResponse");
    selected.value = null;
    return false;
  }
  // Invalidate an older review response before displaying the mutation result.
  refreshSequence++;
  refreshInFlight = false;
  lines.value = lines.value.map(item => sameLine(item, line) ? responseLine : item);
  selected.value = null;
  if (responseLine.status === "pending") resolutionError.value = responseLine.error || app.t("whatnotLiveResolvePending");
  return true;
}
async function resolve(retryLine?: Line) {
  if ((!retryLine && (!selected.value || !valid.value)) || busy.value) return;
  const line = retryLine ?? selected.value!;
  const current = generation;
  busy.value = true;
  try {
    const requestBody = buildResolutionRequest(line, retryLine);
    const result = await fetchWhatnotJson(app, "/integrations/whatnot/live/resolve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requestBody) }, "Failed to match live Whatnot sale.");
    if (current !== generation) return;
    if (result.ok) {
      if (!applyResolutionResult(result.body, line)) return;
      await sync(current);
      if (current === generation) await refresh();
    } else await refresh();
  } catch (error) { if (current === generation) app.notify(String(error), "error"); }
  finally { if (current === generation) busy.value = false; }
}
watch(() => [app.activeScopeType, app.activeWorkspaceId, app.googleAuthEpoch, app.googleProfileEmail, app.whatnotConnectionSummary?.connected], () => { generation++; refreshInFlight = false; lastRevision = undefined; loadError.value = ""; resolutionError.value = ""; enabled.value = false; lines.value = []; selected.value = null; open.value = false; busy.value = false; void refresh(); }, { flush: "sync" });
function onVisibilityChange() { if (!document.hidden) void refresh(); }
onMounted(() => { void refresh(); timer = setInterval(() => void refresh(), 10000); document.addEventListener("visibilitychange", onVisibilityChange); });
onUnmounted(() => { generation++; if (timer) clearInterval(timer); document.removeEventListener("visibilitychange", onVisibilityChange); });
</script>

<template>
  <v-btn v-if="enabled || loadError" icon variant="text" :aria-label="app.t('whatnotLiveTitle')" :title="app.t('whatnotLiveTitle')" @click="open = true; refresh()">
    <v-badge :content="pending.length" :model-value="pending.length > 0" color="warning"><v-icon>mdi-bell-outline</v-icon></v-badge>
  </v-btn>
  <app-dialog-shell :model-value="open" :title="app.t('whatnotLiveTitle')" :max-width="760" @update:model-value="open = $event">
    <p class="mb-4">{{ app.t('whatnotLiveIntro') }}</p>
    <p v-if="loadError" class="text-error mb-3" role="alert">{{ loadError }}</p>
    <p v-if="resolutionError" class="text-error mb-3" role="alert">{{ resolutionError }}</p>
    <p v-if="pending.length === 0">{{ app.t('whatnotLiveEmpty') }}</p>
    <v-card v-for="line in pending" :key="`${line.sellerId}:${line.orderId}:${line.itemId}`" variant="outlined" class="mb-3 pa-3">
      <div class="d-flex flex-wrap align-center justify-space-between ga-2">
        <div><strong>{{ line.title }}</strong><div><span v-if="line.sku">{{ line.sku }} · </span>{{ line.quantity }} · {{ (line.totalCents / 100).toFixed(2) }} {{ line.currency }}</div><div v-if="line.error" class="text-error">{{ line.error }}</div></div>
        <v-btn v-if="line.status === 'pending'" variant="tonal" :disabled="busy" @click="select(line)">{{ app.t('whatnotLiveMatch') }}</v-btn>
        <v-btn v-else variant="tonal" :disabled="busy" @click="resolve(line)">{{ app.t('whatnotLiveRetry') }}</v-btn>
      </div>
    </v-card>
    <template v-if="selected">
      <h3 class="mb-1">{{ selected.title }}</h3>
      <p class="text-caption mb-3">{{ app.t('whatnotLiveSoldQuantity', { count: selected.quantity }) }}</p>
      <v-card v-for="(allocation, index) in allocations" :key="index" variant="tonal" class="pa-3 mb-3">
        <v-select v-model="allocation.lotId" :items="app.lotItems" item-title="title" item-value="value" :label="app.t('whatnotLiveLot')" @update:model-value="allocation.singlesPurchaseEntryId = null; allocation.kind = app.lots.find(l => l.id === allocation.lotId)?.lotType === 'singles' ? 'single' : 'pack'" />
        <v-select v-if="app.lots.find(l => l.id === allocation.lotId)?.lotType === 'singles'" v-model="allocation.singlesPurchaseEntryId" :items="inventoryOptions(allocation.lotId)" item-title="title" item-value="value" :label="app.t('whatnotLiveSingle')" />
        <v-select v-else v-model="allocation.kind" :items="[{title: app.t('whatnotLivePack'), value: 'pack'}, {title: app.t('whatnotLiveBox'), value: 'box'}]" :label="app.t('whatnotLiveKind')" />
        <p v-if="stock(allocation)" class="text-caption mb-2">{{ stock(allocation) }}</p>
        <v-text-field v-model.number="allocation.quantity" type="number" min="1" step="1" :label="app.t('whatnotLiveQuantity')" />
        <v-text-field v-if="customRevenue" v-model="allocation.revenue" inputmode="decimal" :label="app.t('whatnotLiveRevenue')" />
        <v-btn v-if="allocations.length > 1" variant="text" @click="allocations.splice(index, 1)">{{ app.t('whatnotLiveRemove') }}</v-btn>
      </v-card>
      <v-btn variant="tonal" class="mb-2" @click="allocations.push(blank())">{{ app.t('whatnotLiveAdd') }}</v-btn>
      <v-checkbox v-model="customRevenue" :label="app.t('whatnotLiveCustomRevenue')" hide-details />
      <p v-if="customRevenue" class="text-caption">{{ app.t('whatnotLiveRevenueHint', { total: (selected.totalCents / 100).toFixed(2), currency: selected.currency }) }}</p>
      <v-checkbox v-model="remember" :label="app.t('whatnotLiveRemember')" hide-details />
    </template>
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ app.t('whatnotLiveClose') }}</v-btn>
      <v-btn v-if="selected" color="primary" :disabled="!valid || busy" :loading="busy" @click="resolve()">{{ app.t('whatnotLiveSave') }}</v-btn>
    </template>
  </app-dialog-shell>
</template>
