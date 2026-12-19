import { getStoredGoogleIdToken } from "../../../auth/index.ts";
import { resolvePlayBillingPort } from "../../../platform/play-billing/resolvePlayBilling.ts";
import {
  PlayBillingError,
  type PlayBillingPort
} from "../../../platform/play-billing/types.ts";
import {
  resolveApiBaseUrl,
  submitPlayPurchaseVerification
} from "../common/shared.ts";
import {
  formatPlayPurchaseError,
  isAlreadyOwnedPurchaseError
} from "./entitlements-shared.ts";
import type { PlayPurchaseContext } from "./entitlements-purchase-types.ts";

const PLAY_PURCHASE_RECOVERY_MAX_ATTEMPTS = 10;
const PLAY_PURCHASE_RECOVERY_BASE_DELAY_MS = 250;
const PLAY_PURCHASE_RECOVERY_MAX_DELAY_MS = 1200;
const PLAY_PURCHASE_PRECHECK_ATTEMPTS = 4;

const VERIFIED_PURCHASE_MESSAGE = "Purchase verified. Pro features unlocked.";
const VERIFIED_EXISTING_PURCHASE_MESSAGE = "Existing purchase found and verified. Pro features unlocked.";

export type PlayPurchaseDeps = {
  resolveApiBaseUrl: typeof resolveApiBaseUrl;
  getGoogleIdToken: () => string;
  getConfiguredPlayProductId: () => string;
  resolvePlayBillingPort: typeof resolvePlayBillingPort;
  submitPlayPurchaseVerification: typeof submitPlayPurchaseVerification;
  isAlreadyOwnedPurchaseError: typeof isAlreadyOwnedPurchaseError;
  formatPlayPurchaseError: typeof formatPlayPurchaseError;
  sleep: (ms: number) => Promise<void>;
};

export const defaultPlayPurchaseDeps: PlayPurchaseDeps = {
  resolveApiBaseUrl,
  getGoogleIdToken: () => getStoredGoogleIdToken(),
  getConfiguredPlayProductId: () => (import.meta.env.VITE_PLAY_PRO_PRODUCT_ID as string | undefined)?.trim() || "",
  resolvePlayBillingPort,
  submitPlayPurchaseVerification,
  isAlreadyOwnedPurchaseError,
  formatPlayPurchaseError,
  sleep: (ms) => new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  })
};

function resetPlayPurchaseInputs(app: PlayPurchaseContext): void {
  app.purchaseTokenInput = "";
  app.purchaseProductIdInput = "";
  app.purchasePackageNameInput = "";
  app.showVerifyPurchaseModal = false;
}

async function verifyPlayPurchaseToken(
  app: PlayPurchaseContext,
  deps: PlayPurchaseDeps,
  params: {
    baseUrl: string;
    googleIdToken: string;
    purchaseToken: string;
    productId: string;
    successMessage: string;
  }
): Promise<boolean> {
  const verified = await deps.submitPlayPurchaseVerification(app, {
    baseUrl: params.baseUrl,
    googleIdToken: params.googleIdToken,
    purchaseToken: params.purchaseToken,
    productId: params.productId
  });
  if (!verified) {
    return false;
  }

  resetPlayPurchaseInputs(app);
  app.notify(params.successMessage, "success");
  return true;
}

async function tryRecoverExistingPurchase(
  app: PlayPurchaseContext,
  deps: PlayPurchaseDeps,
  params: {
    playBilling: PlayBillingPort | null;
    baseUrl: string;
    googleIdToken: string;
    productId: string;
    attempts: number;
    successMessage: string;
  }
): Promise<boolean> {
  if (!params.playBilling) {
    return false;
  }

  for (let attempt = 0; attempt < params.attempts; attempt += 1) {
    try {
      const listedPurchases = await params.playBilling.listPurchases();
      const existing = listedPurchases.find(
        (purchase) => purchase.productId === params.productId && purchase.state === "purchased"
      );
      if (existing) {
        return verifyPlayPurchaseToken(app, deps, {
          baseUrl: params.baseUrl,
          googleIdToken: params.googleIdToken,
          purchaseToken: existing.purchaseToken,
          productId: params.productId,
          successMessage: params.successMessage
        });
      }
    } catch (error) {
      if (attempt === params.attempts - 1) {
        console.warn("[whatfees] Play purchase recovery failed", error);
      }
    }

    await waitForPurchaseRecoveryRetry(deps, attempt, params.attempts);
  }

  return false;
}

async function waitForPurchaseRecoveryRetry(deps: PlayPurchaseDeps, attempt: number, attempts: number): Promise<void> {
  if (attempt >= attempts - 1) return;
  const delayMs = attempt === 0
    ? 0
    : Math.min(PLAY_PURCHASE_RECOVERY_MAX_DELAY_MS, PLAY_PURCHASE_RECOVERY_BASE_DELAY_MS * Math.pow(2, attempt - 1));
  if (delayMs > 0) await deps.sleep(delayMs);
}

export async function startPlayPurchaseFlow(
  app: PlayPurchaseContext,
  deps: Partial<PlayPurchaseDeps> = {}
): Promise<void> {
  const resolvedDeps = { ...defaultPlayPurchaseDeps, ...deps } satisfies PlayPurchaseDeps;
  if (app.isVerifyingPurchase) {
    return;
  }

  if (app.hasProAccess) {
    app.notify("Pro is already unlocked on this account.", "info");
    return;
  }

  const base = resolvedDeps.resolveApiBaseUrl();
  if (!base) {
    app.notify("Missing API configuration (VITE_API_BASE_URL).", "error");
    return;
  }

  const googleIdToken = resolvedDeps.getGoogleIdToken();
  const productId = resolvedDeps.getConfiguredPlayProductId() || app.purchaseProductIdInput.trim();
  if (!productId) {
    app.notify("Missing Play product configuration (VITE_PLAY_PRO_PRODUCT_ID).", "error");
    return;
  }

  app.isVerifyingPurchase = true;
  let playBilling: PlayBillingPort | null = null;

  try {
    playBilling = await resolvedDeps.resolvePlayBillingPort();
    if (!playBilling || !(await playBilling.isAvailable())) {
      app.notify("Google Play billing is not available in this environment.", "warning");
      return;
    }

    const preCheckRecovered = await tryRecoverExistingPurchase(app, resolvedDeps, {
      playBilling,
      baseUrl: base,
      googleIdToken,
      productId,
      attempts: PLAY_PURCHASE_PRECHECK_ATTEMPTS,
      successMessage: VERIFIED_EXISTING_PURCHASE_MESSAGE
    });
    if (preCheckRecovered) {
      return;
    }

    const purchase = await playBilling.purchase(productId);
    if (purchase.state === "pending") {
      app.notify("Google Play purchase is pending. Pro access will unlock after payment completes.", "info");
      return;
    }
    if (!purchase.purchaseToken) {
      const postPurchaseRecovered = await tryRecoverExistingPurchase(app, resolvedDeps, {
        playBilling,
        baseUrl: base,
        googleIdToken,
        productId,
        attempts: PLAY_PURCHASE_RECOVERY_MAX_ATTEMPTS,
        successMessage: VERIFIED_PURCHASE_MESSAGE
      });
      if (postPurchaseRecovered) {
        return;
      }
      app.notify("Could not read purchase token from Google Play.", "error");
      return;
    }

    const verified = await resolvedDeps.submitPlayPurchaseVerification(app, {
      baseUrl: base,
      googleIdToken,
      purchaseToken: purchase.purchaseToken,
      productId
    });
    if (!verified) return;

    resetPlayPurchaseInputs(app);
    app.notify(VERIFIED_PURCHASE_MESSAGE, "success");
  } catch (error) {
    await handlePlayPurchaseError(app, resolvedDeps, { error, playBilling, base, googleIdToken, productId });
  } finally {
    app.isVerifyingPurchase = false;
  }
}

async function handlePlayPurchaseError(
  app: PlayPurchaseContext,
  resolvedDeps: PlayPurchaseDeps,
  params: { error: unknown; playBilling: PlayBillingPort | null; base: string; googleIdToken: string; productId: string }
): Promise<void> {
  const { error, playBilling, base, googleIdToken, productId } = params;
  const isAbortError = (error instanceof Error && error.name === "AbortError")
    || (error instanceof PlayBillingError && error.code === "cancelled");
  const isAlreadyOwnedError = resolvedDeps.isAlreadyOwnedPurchaseError(error);
  const canTryRecovery = !!playBilling && (!isAbortError || isAlreadyOwnedError);

  if (canTryRecovery) {
    const recovered = await tryRecoverExistingPurchase(app, resolvedDeps, {
      playBilling,
      baseUrl: base,
      googleIdToken,
      productId,
      attempts: PLAY_PURCHASE_RECOVERY_MAX_ATTEMPTS,
      successMessage: VERIFIED_EXISTING_PURCHASE_MESSAGE
    });
    if (recovered) {
      return;
    }
  }

  if (isAbortError && !isAlreadyOwnedError) {
    app.notify("Purchase cancelled.", "info");
    return;
  }

  if (isAlreadyOwnedError) {
    app.notify("Google Play still syncing this purchase. Please wait a few seconds and try again.", "info");
    return;
  }

  console.warn("[whatfees] Play purchase error", error);
  const detail = resolvedDeps.formatPlayPurchaseError(error);
  app.notify(`Could not complete Google Play purchase. ${detail}`, "error");
}

export async function verifyPlayPurchaseFlow(
  app: PlayPurchaseContext,
  deps: Partial<PlayPurchaseDeps> = {}
): Promise<void> {
  const resolvedDeps = { ...defaultPlayPurchaseDeps, ...deps } satisfies PlayPurchaseDeps;
  if (app.isVerifyingPurchase) {
    return;
  }

  const base = resolvedDeps.resolveApiBaseUrl();
  if (!base) {
    app.notify("Missing API configuration (VITE_API_BASE_URL).", "error");
    return;
  }

  const purchaseToken = app.purchaseTokenInput.trim();
  if (!purchaseToken) {
    app.notify("Enter a purchase token to continue.", "warning");
    return;
  }

  const googleIdToken = resolvedDeps.getGoogleIdToken();
  app.isVerifyingPurchase = true;

  try {
    const verified = await resolvedDeps.submitPlayPurchaseVerification(app, {
      baseUrl: base,
      googleIdToken,
      purchaseToken,
      productId: app.purchaseProductIdInput.trim(),
      packageName: app.purchasePackageNameInput.trim()
    });
    if (!verified) return;
    app.purchaseTokenInput = "";
    app.showVerifyPurchaseModal = false;
    app.notify(VERIFIED_PURCHASE_MESSAGE, "success");
  } catch (error) {
    console.warn("[whatfees] Purchase verification error", error);
    app.notify("Could not verify purchase. Please try again.", "error");
  } finally {
    app.isVerifyingPurchase = false;
  }
}
