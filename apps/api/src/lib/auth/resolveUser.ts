import { reportRecoverableError } from "../recoverable-error";
import type { HttpRequest } from "@azure/functions";
import type { ApiConfig } from "../../types";
import { upsertUserProfile } from "../cosmos/entitlementRepository";
import { logAuthTelemetry, type TelemetryLogger, type WorkspaceScope } from "../telemetry";
import { hasBearerAuthHeader, isUnsafeMethod, parseSessionIdFromCookie, CSRF_HEADER_NAME } from "./cookies";
import { createSessionCsrfToken } from "./csrf";
import { HttpError } from "./errors";
import { googleBearerAuthProvider } from "./providers/google";
import type { BearerAuthIdentity, BearerAuthProvider } from "./providers/types";
import { resolveUserIdFromSession, tryIssueSessionCookie } from "./sessions";

interface ResolveUserIdOptions {
  allowBearerAuth?: boolean;
  issueSessionCookie?: boolean;
  telemetry?: {
    logger?: TelemetryLogger | null;
    route: string;
    workspaceScope?: WorkspaceScope;
  };
}

const DEFAULT_BEARER_AUTH_PROVIDERS: BearerAuthProvider[] = [
  googleBearerAuthProvider
];

async function resolveUserIdFromBearer(
  request: HttpRequest,
  config: ApiConfig,
  providers: BearerAuthProvider[]
): Promise<BearerAuthIdentity | null> {
  const authHeader = request.headers.get("authorization") || "";
  const isBearer = authHeader.toLowerCase().startsWith("bearer ");
  if (!isBearer) return null;

  const bearerToken = authHeader.slice(7).trim();
  if (!bearerToken) return null;

  for (const provider of providers) {
    const identity = await provider.resolveIdentityFromBearerToken(bearerToken, config);
    if (identity) {
      return identity;
    }
  }

  throw new HttpError(401, "Invalid Google ID token.");
}

function validateSessionRequest(request: HttpRequest, config: ApiConfig, telemetry: ResolveUserIdOptions["telemetry"]): void {
  if (isUnsafeMethod(request.method) && !hasBearerAuthHeader(request)) {
    const sessionId = parseSessionIdFromCookie(request, config);
    const expectedCsrfToken = sessionId ? createSessionCsrfToken(sessionId, config) : "";
    const providedCsrfToken = String(request.headers.get(CSRF_HEADER_NAME) || "").trim();
    if (!providedCsrfToken || !expectedCsrfToken || providedCsrfToken !== expectedCsrfToken) {
      if (telemetry) {
        logAuthTelemetry({
          logger: telemetry.logger,
          level: "warn",
          request,
          config,
          route: telemetry.route,
          workspaceScope: telemetry.workspaceScope,
          authMethod: "session",
          authResult: "403",
          outcome: "invalid_csrf"
        });
      }
      throw new HttpError(403, "Invalid CSRF token.");
    }
  }
  if (telemetry) {
    logAuthTelemetry({
      logger: telemetry.logger,
      request,
      config,
      route: telemetry.route,
      workspaceScope: telemetry.workspaceScope,
      authMethod: "session",
      authResult: "success",
      outcome: "session_authenticated"
    });
  }
}

function rejectBearerAuthentication(
  request: HttpRequest,
  config: ApiConfig,
  telemetry: ResolveUserIdOptions["telemetry"],
  hasSessionCookie: boolean
): never {

  if (telemetry) {
    const hasBearerHeader = hasBearerAuthHeader(request);
    logAuthTelemetry({
      logger: telemetry.logger,
      level: "warn",
      request,
      config,
      route: telemetry.route,
      workspaceScope: telemetry.workspaceScope,
      authMethod: hasBearerHeader ? "bearer" : "none",
      authResult: "401",
      outcome: hasBearerHeader
        ? "bearer_not_allowed"
        : (hasSessionCookie ? "session_missing_or_expired" : "authentication_required")
    });
  }
  throw new HttpError(401, "Authentication is required.");
}

async function completeBearerAuthentication(
  request: HttpRequest,
  config: ApiConfig,
  options: ResolveUserIdOptions,
  bearerIdentity: BearerAuthIdentity,
  hasSessionCookie: boolean
): Promise<void> {
  const telemetry = options.telemetry;
  if (bearerIdentity.displayName) {
    try {
      await upsertUserProfile(config, {
        userId: bearerIdentity.userId,
        displayName: bearerIdentity.displayName,
        displayNameSource: "provider",
        photoUrl: bearerIdentity.photoUrl
      });
    } catch (error) {
      reportRecoverableError("auth.profile.enrichment", error);
    }
  }
  if (options.issueSessionCookie !== false) {
    await tryIssueSessionCookie(request, config, bearerIdentity.userId);
  }
  if (telemetry) {
    logAuthTelemetry({
      logger: telemetry.logger,
      request,
      config,
      route: telemetry.route,
      workspaceScope: telemetry.workspaceScope,
      authMethod: "bearer",
      authResult: "success",
      outcome: hasSessionCookie ? "session_fallback_to_bearer" : "bearer_authenticated"
    });
  }
}
export async function resolveUserId(
  request: HttpRequest,
  config: ApiConfig,
  options: ResolveUserIdOptions = {}
): Promise<string> {
  const telemetry = options.telemetry;
  const hasSessionCookie = !!parseSessionIdFromCookie(request, config);
  const sessionUserId = await resolveUserIdFromSession(request, config);
  if (sessionUserId) {
    validateSessionRequest(request, config, telemetry);
    return sessionUserId;
  }

  if (!options.allowBearerAuth) rejectBearerAuthentication(request, config, telemetry, hasSessionCookie);

  let bearerIdentity: BearerAuthIdentity | null;
  try {
    bearerIdentity = await resolveUserIdFromBearer(request, config, DEFAULT_BEARER_AUTH_PROVIDERS);
  } catch (error) {
    if (telemetry && error instanceof HttpError && error.status === 401) {
      logAuthTelemetry({
        logger: telemetry.logger,
        level: "warn",
        request,
        config,
        route: telemetry.route,
        workspaceScope: telemetry.workspaceScope,
        authMethod: "bearer",
        authResult: "401",
        outcome: hasSessionCookie ? "session_fallback_invalid_bearer" : "invalid_bearer_token"
      });
    }
    throw error;
  }
  if (bearerIdentity) {
    await completeBearerAuthentication(request, config, options, bearerIdentity, hasSessionCookie);
    return bearerIdentity.userId;
  }

  if (telemetry) {
    logAuthTelemetry({
      logger: telemetry.logger,
      level: "warn",
      request,
      config,
      route: telemetry.route,
      workspaceScope: telemetry.workspaceScope,
      authMethod: "none",
      authResult: "401",
      outcome: hasSessionCookie ? "session_missing_or_expired" : "authentication_required"
    });
  }
  throw new HttpError(401, "Authentication is required.");
}
