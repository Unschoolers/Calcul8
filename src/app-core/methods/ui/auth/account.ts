import { reportRecoverableError } from "../../../shared/recoverable-error.ts";
import type {
  AuthAccountContext,
  AuthMethodState
} from "../../../context/auth.ts";
import type { FeatureMethodImplementation } from "../../../context/runtime.ts";
import { clearEntitlementCache, fetchWithRetry, handleExpiredAuth, resolveApiBaseUrl } from "../common/shared.ts";
import {
  disableGoogleAutoSignIn,
  buildSessionHeaders,
  clearStoredCsrfToken,
  clearStoredGoogleIdToken,
  clearStoredGoogleProfileCache,
  clearStoredSessionUserId
} from "../../../auth/index.ts";
import { STORAGE_KEYS } from "../../../storageKeys.ts";
import { resolveIdentityCredential } from "../../../platform/identity/resolveIdentityCredential.ts";

function clearAppLocalStorage(): void {
  try {
    const keys: string[] = [];
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (typeof key === "string") keys.push(key);
      }
    }

    for (const key of keys) {
      if (!key.startsWith("whatfees_")) continue;
      localStorage.removeItem(key);
    }
  } catch (error) {
    reportRecoverableError("auth.storage.cleanup", error);
  }
}

function clearLocalAuthState(app: AuthAccountContext): void {
  clearStoredGoogleIdToken();
  clearStoredGoogleProfileCache();
  clearStoredSessionUserId();
  clearStoredCsrfToken();
  clearEntitlementCache();
  try {
    localStorage.removeItem(STORAGE_KEYS.PRO_ACCESS);
    localStorage.removeItem(STORAGE_KEYS.ACTIVE_SCOPE_TYPE);
    localStorage.removeItem(STORAGE_KEYS.ACTIVE_WORKSPACE_ID);
  } catch (error) {
    reportRecoverableError("auth.storage.cleanup", error);
  }
  app.hasProAccess = false;
  app.availableWorkspaces = [];
  app.workspaceMembers = [];
  app.showWorkspaceMembersModal = false;
  app.showLeaveWorkspaceModal = false;
  app.activeScopeType = "personal";
  app.activeWorkspaceId = null;
  app.googleAuthEpoch += 1;
}

function reloadAppSoon(): void {
  try {
    window.setTimeout(() => window.location.reload(), 180);
  } catch (error) {
    reportRecoverableError("auth.reload", error);
  }
}

function disableGoogleIdentityAutoSelect(): void {
  try {
    const googleId = (window as Window & {
      google?: {
        accounts?: {
          id?: {
            disableAutoSelect?: () => void;
            cancel?: () => void;
          };
        };
      };
    }).google?.accounts?.id;

    googleId?.cancel?.();
    googleId?.disableAutoSelect?.();
  } catch (error) {
    reportRecoverableError("auth.google.cleanup", error);
  }
}

async function clearProviderCredentialState(): Promise<void> {
  try {
    await resolveIdentityCredential()?.clearCredentialState();
  } catch (error) {
    // Server revocation remains authoritative; provider cleanup is best effort.
    console.warn("[whatfees][auth] provider credential cleanup failed", error);
  }
}

async function postAccountAction(
  app: AuthAccountContext,
  path: string,
  fallbackMessage: string,
  options: { returnFailureResponse?: boolean } = {}
): Promise<Response | null> {
  const baseUrl = resolveApiBaseUrl();
  if (!baseUrl) {
    app.notify("Account actions are unavailable until the API base URL is configured.", "warning");
    return null;
  }

  const requestUrl = `${baseUrl}${path}`;
  const response = await fetchWithRetry(requestUrl, {
    method: "POST",
    headers: buildSessionHeaders()
  });

  if (response.status === 401) {
    handleExpiredAuth(app);
    app.notify("Your sign-in expired. Please sign in again.", "warning");
    return null;
  }

  if (!response.ok) {
    if (options.returnFailureResponse !== true) {
      app.notify(fallbackMessage, "error");
      return null;
    }
  }

  return response;
}

export const uiAccountMethods = {
  async logoutCurrentSession(): Promise<void> {
    const response = await postAccountAction(this, "/auth/logout", "Failed to sign out.", {
      returnFailureResponse: true
    });
    if (!response) return;

    disableGoogleAutoSignIn();
    disableGoogleIdentityAutoSelect();
    await clearProviderCredentialState();
    clearLocalAuthState(this);
    if (response.ok) {
      this.notify("Signed out.", "success");
    } else {
      this.notify(
        "Signed out on this device, but server session revocation could not be confirmed.",
        "warning"
      );
    }
    reloadAppSoon();
  },

  async clearPersonalAccountData(): Promise<void> {
    const response = await postAccountAction(
      this,
      "/account/delete",
      "Failed to clear your account data."
    );
    if (!response) return;

    clearAppLocalStorage();
    disableGoogleAutoSignIn();
    disableGoogleIdentityAutoSelect();
    await clearProviderCredentialState();
    clearLocalAuthState(this);
    this.notify("Your personal cloud and local app data were cleared.", "success");
    reloadAppSoon();
  }
} satisfies FeatureMethodImplementation<
  AuthAccountContext,
  Pick<AuthMethodState, "logoutCurrentSession" | "clearPersonalAccountData">
>;

