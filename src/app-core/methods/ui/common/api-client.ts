import {
    getStoredCsrfToken,
    setStoredSessionUserId,
    setStoredCsrfToken
} from "../../../auth/index.ts";
import type { AuthEntitlementSessionContext } from "../../../context/entitlements.ts";
import { STORAGE_KEYS } from "../../../storageKeys.ts";
import { isApiRequestAborted } from "../../../shared/api-error-message.ts";
import { handleExpiredAuth } from "../entitlements/entitlement-cache.ts";

export { isApiNetworkFailure, isApiRequestAborted } from "../../../shared/api-error-message.ts";

export interface FetchRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  maxRetryDelayMs?: number;
  /** Opt in only when the request carries a stable mutation identity. */
  retryUnsafeMethods?: boolean;
  /** Stop dispatch and auth side effects when the request's owning view/session changes. */
  isRequestCurrent?: () => boolean;
}

const API_MAX_RETRY_ATTEMPTS = 3;
const API_BASE_RETRY_DELAY_MS = 500;
const API_FETCH_TIMEOUT_MS = 12_000;
const API_MAX_RETRY_DELAY_MS = 8_000;

type ApiBaseStorage = {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
};

function resolveApiBaseStorage(): ApiBaseStorage | null {
  const candidate = (globalThis as { localStorage?: unknown }).localStorage;
  if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function")) return null;

  // Node 25 exposes a placeholder localStorage object that warns when storage
  // methods are read without a configured --localstorage-file. Check method
  // presence before touching them so non-browser tests stay quiet.
  const target = candidate as object;
  if (!("getItem" in target)) return null;

  const storage = candidate as { getItem?: unknown; setItem?: unknown };
  const getItem = storage.getItem;
  if (typeof getItem !== "function") return null;

  const setItem = "setItem" in target ? storage.setItem : undefined;
  return {
    getItem(key: string): string | null {
      const value = (getItem as (this: unknown, key: string) => unknown).call(candidate, key);
      if (value == null) return null;
      return String(value);
    },
    setItem: typeof setItem === "function"
      ? (key: string, value: string): void => {
        (setItem as (this: unknown, key: string, value: string) => void).call(candidate, key, value);
      }
      : undefined
  };
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError();
}

function throwIfRequestIsStale(isRequestCurrent: (() => boolean) | undefined): void {
  if (isRequestCurrent && !isRequestCurrent()) throw createAbortError();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timeoutId = globalThis.setTimeout(done, ms);
    const onAbort = (): void => {
      globalThis.clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };
    function done(): void {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
}

function canRetryRequest(method: string | undefined, allowUnsafeRetry: boolean): boolean {
  return !isUnsafeMethod(method) || allowUnsafeRetry;
}

function waitForCallerOrShared<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return shared;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    shared.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
    if (signal.aborted) onAbort();
  });
}

function linkResponseBodyToCaller(
  response: Response,
  callerSignal: AbortSignal | undefined,
  requestController: AbortController,
  removeRequestAbortListener: () => void
): { response: Response; keepCallerListener: boolean } {
  if (!callerSignal || !response.body) return { response, keepCallerListener: false };

  const reader = response.body.getReader();
  let outputController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let finished = false;
  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    callerSignal.removeEventListener("abort", onAbort);
    removeRequestAbortListener();
  };
  const onAbort = (): void => {
    if (finished) return;
    requestController.abort();
    cleanup();
    void reader.cancel(createAbortError()).catch(() => undefined);
    outputController?.error(createAbortError());
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      outputController = controller;
      callerSignal.addEventListener("abort", onAbort, { once: true });
      if (callerSignal.aborted) onAbort();
    },
    pull(controller) {
      if (finished) return;
      return reader.read().then(({ done, value }) => {
        if (finished) return;
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(value);
      }, error => {
        if (finished) return;
        cleanup();
        controller.error(error);
      });
    },
    cancel(reason) {
      if (!finished) {
        cleanup();
        return reader.cancel(reason);
      }
    }
  });
  const linkedResponse = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
  Object.defineProperties(linkedResponse, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type }
  });
  return {
    response: linkedResponse,
    keepCallerListener: !finished
  };
}

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (!retryAfter) return null;

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const dateMs = Date.parse(retryAfter);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function isUnsafeMethod(method: string | undefined): boolean {
  const normalized = String(method || "GET").trim().toUpperCase();
  return normalized !== "GET" && normalized !== "HEAD" && normalized !== "OPTIONS";
}

interface RefreshAuthResponse {
  userId?: unknown;
}

let authRefreshPromise: Promise<boolean> | null = null;

function normalizeResponseUserId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveApiBaseUrl(): string {
  const storage = resolveApiBaseStorage();
  const configuredApiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || "";
  if (configuredApiBase) {
    const normalized = configuredApiBase.replace(/\/+$/, "");
    storage?.setItem?.(STORAGE_KEYS.API_BASE_URL, normalized);
    return normalized;
  }
  const cachedBase = String(storage?.getItem(STORAGE_KEYS.API_BASE_URL) || "").trim();
  if (cachedBase) return cachedBase.replace(/\/+$/, "");
  return "";
}

function prepareRequestHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers ?? {});
  const csrfToken = getStoredCsrfToken();
  if (isUnsafeMethod(init.method) && csrfToken && !headers.has("x-csrf-token")) {
    headers.set("x-csrf-token", csrfToken);
  }
  return headers;
}

function recordResponseCsrfToken(response: Response): void {
  const token = (response.headers.get("x-csrf-token") || "").trim();
  if (token) setStoredCsrfToken(token);
}

function calculateRetryDelay(attempt: number, base: number, max: number, retryAfter: number | null = null): number {
  const exponentialDelayMs = base * Math.pow(2, attempt - 1);
  const jitterMs = Math.round(Math.random() * 200);
  return Math.min(max, retryAfter ?? exponentialDelayMs + jitterMs);
}

function normalizeAttemptError(error: unknown, signal: AbortSignal | undefined, timedOut: boolean): unknown {
  if (signal?.aborted || (isApiRequestAborted(error) && !timedOut)) throw createAbortError();
  return timedOut ? new DOMException("The request timed out.", "TimeoutError") : error;
}

function createRequestAttempt(callerSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forwardAbort = (): void => controller.abort();
  const removeRequestAbortListener = (): void => callerSignal?.removeEventListener("abort", forwardAbort);
  callerSignal?.addEventListener("abort", forwardAbort, { once: true });
  return {
    controller,
    removeRequestAbortListener,
    hasTimedOut: () => timedOut,
    cleanup(keepCallerListener: boolean) {
      globalThis.clearTimeout(timeoutId);
      if (!keepCallerListener) removeRequestAbortListener();
    }
  };
}

function shouldStopRetryingResponse(response: Response, attempt: number, permittedAttempts: number): boolean {
  return !isRetryableStatus(response.status) || attempt >= permittedAttempts;
}

function shouldStopRetryingFailure(failure: unknown, attempt: number, permittedAttempts: number): boolean {
  return !isRetryableError(failure) || attempt >= permittedAttempts;
}

export async function fetchWithRetry(
  input: string,
  init: RequestInit,
  {
    maxAttempts = API_MAX_RETRY_ATTEMPTS,
    baseDelayMs = API_BASE_RETRY_DELAY_MS,
    timeoutMs = API_FETCH_TIMEOUT_MS,
    maxRetryDelayMs = API_MAX_RETRY_DELAY_MS,
    retryUnsafeMethods = false,
    isRequestCurrent
  }: FetchRetryOptions = {}
): Promise<Response> {
  const callerSignal = init.signal ?? undefined;
  const permittedAttempts = canRetryRequest(init.method, retryUnsafeMethods) ? maxAttempts : 1;
  let attempt = 0;

  while (true) {
    throwIfAborted(callerSignal);
    throwIfRequestIsStale(isRequestCurrent);
    attempt += 1;

    const requestHeaders = prepareRequestHeaders(init);
    const requestAttempt = createRequestAttempt(callerSignal, timeoutMs);
    let keepCallerListener = false;

    try {
      const response = await fetch(input, {
        ...init,
        headers: requestHeaders,
        credentials: init.credentials ?? "include",
        signal: requestAttempt.controller.signal
      });
      throwIfAborted(callerSignal);
      if (isRequestCurrent && !isRequestCurrent()) {
        await response.body?.cancel().catch(() => undefined);
        throw createAbortError();
      }
      if (requestAttempt.hasTimedOut()) throw new DOMException("The request timed out.", "TimeoutError");
      recordResponseCsrfToken(response);

      if (shouldStopRetryingResponse(response, attempt, permittedAttempts)) {
        const linkedResponse = linkResponseBodyToCaller(response, callerSignal, requestAttempt.controller, requestAttempt.removeRequestAbortListener);
        keepCallerListener = linkedResponse.keepCallerListener;
        return linkedResponse.response;
      }

      const retryAfterMs = parseRetryAfterMs(response.headers);
      const delayMs = calculateRetryDelay(attempt, baseDelayMs, maxRetryDelayMs, retryAfterMs);
      await response.body?.cancel().catch(() => undefined);
      await sleep(delayMs, callerSignal);
    } catch (error) {
      const failure = normalizeAttemptError(error, callerSignal, requestAttempt.hasTimedOut());
      if (shouldStopRetryingFailure(failure, attempt, permittedAttempts)) {
        throw failure;
      }
      await sleep(calculateRetryDelay(attempt, baseDelayMs, maxRetryDelayMs), callerSignal);
    } finally {
      requestAttempt.cleanup(keepCallerListener);
    }
  }
}

type AuthenticatedApiOptions = {
  expireAuthOn401?: boolean;
  retryUnsafeMethods?: boolean;
  bootstrapAuthOn401?: (signal?: AbortSignal) => Promise<boolean>;
  isRequestCurrent?: () => boolean;
};

export async function fetchAuthenticatedApiResponse(
  app: AuthEntitlementSessionContext,
  path: string,
  init: RequestInit,
  options: AuthenticatedApiOptions = {}
): Promise<Response> {
  const baseUrl = resolveApiBaseUrl();
  if (!baseUrl) {
    throw new Error("API base URL is not configured.");
  }
  const requestUrl = `${baseUrl}${path}`;

  const buildRequestInit = (): RequestInit => ({
    ...init,
    headers: new Headers(init.headers ?? {})
  });

  const response = await fetchWithRetry(requestUrl, buildRequestInit(), options);

  if (response.status !== 401 || (options.expireAuthOn401 === false && !options.bootstrapAuthOn401)) {
    return response;
  }

  throwIfRequestIsStale(options.isRequestCurrent);
  const signal = init.signal ?? undefined;
  let refreshed = await waitForCallerOrShared(refreshAuthSessionSingleFlight(baseUrl), signal);
  throwIfRequestIsStale(options.isRequestCurrent);
  if (!refreshed && options.bootstrapAuthOn401) {
    throwIfRequestIsStale(options.isRequestCurrent);
    refreshed = await waitForCallerOrShared(options.bootstrapAuthOn401(signal), signal);
    throwIfRequestIsStale(options.isRequestCurrent);
  }
  if (!refreshed) {
    expireAuthIfRequested(app, options);
    return response;
  }

  // A 401 is an explicit auth denial. Replay once after recovery even for
  // mutations; ambiguous failures still require an explicit policy.
  await response.body?.cancel().catch(() => undefined);
  throwIfRequestIsStale(options.isRequestCurrent);
  const retryResponse = await fetchWithRetry(requestUrl, buildRequestInit(), options);
  throwIfRequestIsStale(options.isRequestCurrent);
  if (retryResponse.status === 401) expireAuthIfRequested(app, options);
  return retryResponse;
}

function expireAuthIfRequested(app: AuthEntitlementSessionContext, options: AuthenticatedApiOptions): void {
  if (options.expireAuthOn401 === false) return;
  throwIfRequestIsStale(options.isRequestCurrent);
  handleExpiredAuth(app);
}

function refreshAuthSessionSingleFlight(baseUrl: string): Promise<boolean> {
  if (authRefreshPromise) return authRefreshPromise;
  authRefreshPromise = tryRefreshAuthSession(baseUrl).finally(() => {
    authRefreshPromise = null;
  });
  return authRefreshPromise;
}

async function tryRefreshAuthSession(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetchWithRetry(`${baseUrl}/auth/refresh`, {
      method: "POST"
    }, {
      maxAttempts: 1
    });
    if (!response.ok) return false;

    let payload: RefreshAuthResponse | null = null;
    try {
      payload = await response.json() as RefreshAuthResponse;
    } catch {
      payload = null;
    }

    const userId = normalizeResponseUserId(payload?.userId);
    if (userId) {
      setStoredSessionUserId(userId);
    }
    return true;
  } catch {
    return false;
  }
}
