import { reportRecoverableError } from "./shared/recoverable-error.ts";
import type { AppState, AppTab, PortfolioDashboardPreset, PortfolioLotTypeFilter } from "../types/app.ts";
import { primeStoredAuthSecretsFromStorage } from "./auth/index.ts";
import type { LivePricingHydrationContext, SalesFreshnessContext } from "./context/commerce.ts";
import type { AppLifecycleObject, AppMountContext, AppUnmountContext } from "./context/lifecycle.ts";
import { isDevNoLoginRoute } from "./dev-nologin.ts";
import { hydrateAuthoritativeLivePricingForLot } from "./methods/config-live-pricing.ts";
import { refreshPersonalLotSalesIfStale } from "./methods/sales-freshness.ts";
import { closeStripeEmbeddedCheckout, handleStripeCheckoutReturn } from "./methods/ui/entitlements/entitlements-stripe.ts";
import { stopWorkspaceConfigSyncPush } from "./methods/ui/workspace/workspace-config-sync.ts";
import { refreshWorkspaceRealtime, stopWorkspaceRealtime } from "./methods/ui/workspace/workspace-realtime.ts";
import {
    getScopedLastLotStorageKey,
    getScopedLastSyncedPayloadHashKey,
    readStorage,
    STORAGE_KEYS
} from "./storageKeys.ts";
import { cancelTabPrewarm, scheduleTabPrewarm } from "./tab-prewarm.ts";
import { getActiveStorageScope } from "./workspace-scope.ts";
import { getTodayDate } from "./methods/config-shared.ts";

function isAppTab(value: unknown): value is AppTab {
  return value === "config" || value === "live" || value === "sales" || value === "portfolio" || value === "wheel";
}

function isPortfolioLotTypeFilter(value: unknown): value is PortfolioLotTypeFilter {
  return value === "both" || value === "bulk" || value === "singles";
}

function isPortfolioDashboardPreset(value: unknown): value is PortfolioDashboardPreset {
  return value === "all"
    || value === "active"
    || value === "needs_first_sale"
    || value === "at_risk"
    || value === "profit_winners"
    || value === "finished";
}

function refreshForegroundLotSales(context: SalesFreshnessContext): void {
  const currentLotId = Number(context.currentLotId);
  if (!Number.isFinite(currentLotId) || currentLotId <= 0) return;

  void refreshPersonalLotSalesIfStale(context, currentLotId).catch((error) => {
    console.warn("Failed to refresh current lot sales on foreground", error);
  });
}

function canBindForegroundSalesListeners(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

export function refreshWhatnotFeeDate(context: Pick<AppState, "whatnotFeeDateOnly">): void {
  const dateOnly = getTodayDate();
  if (context.whatnotFeeDateOnly !== dateOnly) context.whatnotFeeDateOnly = dateOnly;
}

export function scheduleWhatnotFeeDateRefresh(context: Pick<AppState, "whatnotFeeDateOnly" | "whatnotFeeDateTimeoutId">): void {
  if (typeof window === "undefined") return;
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  context.whatnotFeeDateTimeoutId = window.setTimeout(() => {
    refreshWhatnotFeeDate(context);
    scheduleWhatnotFeeDateRefresh(context);
  }, Math.max(50, nextMidnight - now.getTime() + 50));
}

export function clearWhatnotFeeDateRefresh(context: Pick<AppState, "whatnotFeeDateTimeoutId">): void {
  if (context.whatnotFeeDateTimeoutId == null || typeof window === "undefined") return;
  window.clearTimeout(context.whatnotFeeDateTimeoutId);
  context.whatnotFeeDateTimeoutId = null;
}

function hydrateForegroundLivePricing(context: LivePricingHydrationContext): void {
  const currentLotId = Number(context.currentLotId);
  if (!Number.isFinite(currentLotId) || currentLotId <= 0) return;

  void hydrateAuthoritativeLivePricingForLot(context, currentLotId).catch((error) => {
    console.warn("Failed to hydrate current lot live pricing", error);
  });
}

function retryForegroundLivePricing(context: AppMountContext): void {
  // Ensure live pricing is fetched after auth/bootstrap completes on reload.
  // Some auth providers initialize asynchronously; retry a few times so
  // the current lot receives its live pricing without requiring user action.
  void (async () => {
    const retryDelays = [0, 1500, 4000];
    for (const delayMs of retryDelays) {
      if (delayMs) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
      const currentLotId = Number(context.currentLotId);
      if (!Number.isFinite(currentLotId) || currentLotId <= 0) return;
      if (
        context.livePricingHydratedLotId === currentLotId
        && (context.livePricingHydrationStatus === "hydrated" || context.livePricingHydrationStatus === "missing")
      ) {
        return;
      }
      hydrateForegroundLivePricing(context);
    }
  })();
}

function readPreference<T>(key: string, decode: (value: string | null) => T): T | undefined {
  try {
    return decode(localStorage.getItem(key));
  } catch (error) {
    // Storage key names here are fixed preference identifiers, not account data.
    reportRecoverableError("startup.preference.read", error);
    return undefined;
  }
}

function restoreDisplayPreferences(context: AppMountContext): void {
  const lotIds = readPreference(STORAGE_KEYS.PORTFOLIO_FILTER_IDS, raw => {
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const validLotIds = new Set(context.lots.map(lot => lot.id));
    return parsed.map(Number).filter(id => Number.isFinite(id) && validLotIds.has(id));
  });
  if (lotIds) context.portfolioLotFilterIds = lotIds;

  const typeFilter = readPreference(STORAGE_KEYS.PORTFOLIO_FILTER_TYPE, value => value);
  if (isPortfolioLotTypeFilter(typeFilter)) context.portfolioLotTypeFilter = typeFilter;
  const preset = readPreference(STORAGE_KEYS.PORTFOLIO_DASHBOARD_PRESET, value => value);
  if (isPortfolioDashboardPreset(preset)) context.portfolioDashboardPreset = preset;

  context.lastSyncedPayloadHash = readPreference(
    getScopedLastSyncedPayloadHashKey(getActiveStorageScope(context)), value => value
  ) ?? null;

  const tab = readPreference(STORAGE_KEYS.LAST_TAB, value => value);
  if (isAppTab(tab) && (tab === "config" || context.currentLotId)) context.currentTab = tab;

  const theme = readPreference(STORAGE_KEYS.THEME, value => value);
  if (theme === "unionArenaDark" || theme === "unionArenaLight") {
    try {
      context.$vuetify.theme.change(theme);
    } catch (error) {
      reportRecoverableError("startup.theme.apply", error);
    }
  }
}

function removeLifecycleListeners(context: AppUnmountContext): void {
  if (context.onlineListener) window.removeEventListener("online", context.onlineListener);
  if (context.offlineListener) window.removeEventListener("offline", context.offlineListener);
  if (typeof window !== "undefined" && context.windowFocusListener) {
    window.removeEventListener("focus", context.windowFocusListener);
    context.windowFocusListener = null;
  }
  if (typeof document !== "undefined" && context.documentVisibilityListener) {
    document.removeEventListener("visibilitychange", context.documentVisibilityListener);
    context.documentVisibilityListener = null;
  }
  if (context.beforeInstallPromptListener) window.removeEventListener("beforeinstallprompt", context.beforeInstallPromptListener);
  if (context.appInstalledListener) window.removeEventListener("appinstalled", context.appInstalledListener);
  if (context.serviceWorkerLoadListener) {
    window.removeEventListener("load", context.serviceWorkerLoadListener);
    context.serviceWorkerLoadListener = null;
  }
  if ("serviceWorker" in navigator && context.serviceWorkerControllerChangeListener) {
    navigator.serviceWorker.removeEventListener("controllerchange", context.serviceWorkerControllerChangeListener);
    context.serviceWorkerControllerChangeListener = null;
  }
}

export const appLifecycle: AppLifecycleObject = {
  mounted() {
    refreshWhatnotFeeDate(this);
    if (canBindForegroundSalesListeners()) scheduleWhatnotFeeDateRefresh(this);
    primeStoredAuthSecretsFromStorage();
    try {
      const inviteToken = new URLSearchParams(window.location.search).get("invite");
      this.pendingWorkspaceInviteToken = String(inviteToken || "").trim();
      const whatnotStatus = new URLSearchParams(window.location.search).get("whatnot");
      this.whatnotCallbackStatus = whatnotStatus === "connected" || whatnotStatus === "error"
        ? whatnotStatus
        : null;
      this.whatnotCallbackMessage = String(
        new URLSearchParams(window.location.search).get("whatnotMessage") || ""
      ).trim();
    } catch {
      this.pendingWorkspaceInviteToken = "";
      this.whatnotCallbackStatus = null;
      this.whatnotCallbackMessage = "";
    }

    this.loadLotsFromStorage();
    // Show the last scoped customer labels immediately, then reconcile with the
    // authoritative API once the auth session is available.
    void this.hydrateBuyerProfiles();

    const storageScope = getActiveStorageScope(this);
    const scopedLastLotKey = getScopedLastLotStorageKey(storageScope);
    const last = Number(readStorage(scopedLastLotKey));
    if (last && this.lots.some((p) => p.id === last)) {
      this.currentLotId = last;
      this.loadLot();
    } else if (this.lots.length > 0) {
      this.currentLotId = this.lots[0].id;
      this.loadLot();
    }

    restoreDisplayPreferences(this);

    this.getExchangeRate();
    this.loadSalesFromStorage();
    this.loadWheelFromStorage();
    this.syncLivePricesFromDefaults();
    retryForegroundLivePricing(this);
    if (typeof this.syncGuidedOnboarding === "function") {
      this.syncGuidedOnboarding();
    }
    void (async () => {
      try {
        if (isDevNoLoginRoute()) return;
        const stripeReturn = await handleStripeCheckoutReturn(this);
        if (stripeReturn !== "success") {
          await this.debugLogEntitlement(false);
        }
      } finally {
        this.isAuthSessionResolving = false;
        this.$nextTick(() => {
          this.renderGoogleSignInButton();
          this.initGoogleAutoLogin();
        });
      }
    })();
    if (this.isGoogleSignedIn && !isDevNoLoginRoute()) {
      this.startCloudSyncScheduler();
    }
    if (isDevNoLoginRoute()) {
      scheduleTabPrewarm(this);
    }
    if (!isDevNoLoginRoute()) {
      refreshWorkspaceRealtime(this);
    }
    if (canBindForegroundSalesListeners()) {
      this.windowFocusListener = () => {
        refreshWhatnotFeeDate(this);
        if (!isDevNoLoginRoute()) {
          refreshForegroundLotSales(this);
          void this.checkForAndroidAppUpdate();
        }
      };
      window.addEventListener("focus", this.windowFocusListener);
      this.documentVisibilityListener = () => {
        if (document.visibilityState !== "visible") return;
        refreshWhatnotFeeDate(this);
        if (!isDevNoLoginRoute()) {
          refreshForegroundLotSales(this);
          void this.checkForAndroidAppUpdate();
        }
      };
      document.addEventListener("visibilitychange", this.documentVisibilityListener);
    }

    if (import.meta.env.DEV) {
      void this.unregisterServiceWorkersForDev();
    } else {
      this.setupPwaUiHandlers();
      this.registerServiceWorker();
    }
  },

  beforeUnmount() {
    clearWhatnotFeeDateRefresh(this);
    cancelTabPrewarm(this);
    if (typeof this.stopGuidedOnboarding === "function") {
      this.stopGuidedOnboarding();
    }
    void closeStripeEmbeddedCheckout(this);
    this.stopCloudSyncScheduler();
    stopWorkspaceConfigSyncPush(this);
    stopWorkspaceRealtime(this);
    this.stopOfflineReconnectScheduler();
    if (this.salesChart) {
      const maybeDestroy = (this.salesChart as { destroy?: () => void }).destroy;
      if (typeof maybeDestroy === "function") {
        maybeDestroy.call(this.salesChart);
      }
      this.salesChart = null;
    }
    if (this.portfolioChart) {
      const maybeDestroy = (this.portfolioChart as { destroy?: () => void }).destroy;
      if (typeof maybeDestroy === "function") {
        maybeDestroy.call(this.portfolioChart);
      }
      this.portfolioChart = null;
    }
    if (this.syncStatusResetTimeoutId != null) {
      window.clearTimeout(this.syncStatusResetTimeoutId);
      this.syncStatusResetTimeoutId = null;
    }
    if (this.serviceWorkerUpdateIntervalId != null) {
      window.clearInterval(this.serviceWorkerUpdateIntervalId);
      this.serviceWorkerUpdateIntervalId = null;
    }
    removeLifecycleListeners(this);
    this.hasPwaUiHandlersBound = false;
    this.hasRegisteredServiceWorkerLifecycle = false;
  }
};
