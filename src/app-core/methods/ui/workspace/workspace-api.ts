import type { WorkspaceApiContext } from "../../../context/workspace.ts";
import { fetchAuthenticatedApiResponse, handleExpiredAuth, isApiNetworkFailure, isApiRequestAborted, resolveApiBaseUrl } from "../common/shared.ts";
import { getStoredGoogleIdToken, hasAuthSignal } from "../../../auth/index.ts";
import { bootstrapServerSessionStatus } from "../auth/auth-session.ts";
import { parseWorkspaceApiError } from "./workspace-ui-helpers.ts";
import { translateAppMessage } from "../../../i18n/index.ts";

export function getGoogleIdToken(): string {
  const token = getStoredGoogleIdToken();
  if (token) return token;
  return hasAuthSignal() ? "session" : "";
}

export async function fetchWorkspaceJson(
  app: WorkspaceApiContext,
  path: string,
  init: RequestInit,
  fallbackMessage: string,
  options: { errorMessagesByCode?: Readonly<Record<string, string>>; retryUnsafeMethods?: boolean } = {}
): Promise<{ ok: true; response: Response; body: unknown } | { ok: false; handled: true }> {
  const baseUrl = resolveApiBaseUrl();
  if (!baseUrl) {
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceApiUnavailableNotice"), "warning");
    return { ok: false, handled: true };
  }

  if (!hasAuthSignal()) {
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceSignInRequiredNotice"), "warning");
    return { ok: false, handled: true };
  }

  let response: Response;
  let bootstrapUnavailable = false;
  try {
    response = await fetchAuthenticatedApiResponse(app, path, init, {
      expireAuthOn401: false,
      retryUnsafeMethods: options.retryUnsafeMethods,
      ...(getStoredGoogleIdToken() ? {
        bootstrapAuthOn401: async (signal) => {
          const result = await bootstrapServerSessionStatus(app, baseUrl, signal);
          bootstrapUnavailable = !result.ok && !result.authExpired;
          return result.ok;
        }
      } : {})
    });
  } catch (error) {
    if (isApiRequestAborted(error)) return { ok: false, handled: true };
    app.notify(
      isApiNetworkFailure(error)
        ? translateAppMessage(app.preferredLanguage, "workspaceOfflineNotice")
        : fallbackMessage,
      "warning"
    );
    return { ok: false, handled: true };
  }

  if (!response.ok) {
    return await handleWorkspaceErrorResponse(app, response, init, { fallbackMessage, errorMessagesByCode: options.errorMessagesByCode, bootstrapUnavailable });
  }

  try {
    return await parseWorkspaceJsonResponse(response);
  } catch (error) {
    if (isApiRequestAborted(error)) return { ok: false, handled: true };
    throw error;
  }
}

async function handleWorkspaceErrorResponse(
  app: WorkspaceApiContext,
  response: Response,
  init: RequestInit,
  options: { fallbackMessage: string; errorMessagesByCode?: Readonly<Record<string, string>>; bootstrapUnavailable: boolean }
): Promise<{ ok: false; handled: true }> {
  if (response.status === 401) {
    if (init.signal?.aborted || options.bootstrapUnavailable) return { ok: false, handled: true };
    handleExpiredAuth(app);
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceSignInExpiredNotice"), "warning");
    return { ok: false, handled: true };
  }

  let message: string;
  try {
    message = await parseWorkspaceApiError(response, options.fallbackMessage, options.errorMessagesByCode);
  } catch (error) {
    if (isApiRequestAborted(error)) return { ok: false, handled: true };
    throw error;
  }
  app.notify(message, "error");
  return { ok: false, handled: true };
}

async function parseWorkspaceJsonResponse(response: Response): Promise<{ ok: true; response: Response; body: unknown }> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isApiRequestAborted(error)) throw error;
    body = null;
  }

  return {
    ok: true,
    response,
    body
  };
}
