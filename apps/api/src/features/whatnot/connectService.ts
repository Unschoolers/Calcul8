import { markLiveScopeActivated } from "../../lib/cosmos/whatnotLiveRepository";
import { fetchLiveSellerIdentity } from "./liveRest";
import { isLiveEnabledForScope } from "./liveTypes";
import { reportRecoverableError } from "../../lib/recoverable-error";
import { HttpError } from "../../lib/auth";
import {
  createWhatnotOAuthState,
  deleteWhatnotConnection,
  getLatestPendingWhatnotImportBatch,
  getWhatnotConnection,
  getWhatnotImportBatch,
  upsertWhatnotConnection
} from "../../lib/cosmos/whatnotRepository";
import {
  buildWhatnotAuthorizeUrl,
  exchangeWhatnotAuthorizationCode,
  fetchWhatnotSellerIdentity,
  resolveWhatnotAppCallbackUrl
} from "../../lib/whatnot";
import type { ApiConfig, WhatnotImportBatchDocument } from "../../types";
import {
  WHATNOT_OAUTH_STATE_TTL_MS,
  createOAuthStateToken,
  createOrConsumeValidOAuthState,
  normalizeId,
  normalizeValidatedAppReturnUrl,
  parseWhatnotConfigured,
  resolveWhatnotScope
} from "./serviceCore";

export async function getWhatnotStatusForActor(
  config: ApiConfig,
  actorUserId: string,
  workspaceId?: string
): Promise<{
  configured: boolean;
  connected: boolean;
  displayName: string;
  externalAccountId: string;
  scopes: string[];
  lastSyncedAt: string | null;
  pendingReviewCount: number;
  pendingBatchId: string | null;
}> {
  const scope = await resolveWhatnotScope(config, actorUserId, workspaceId, false);
  const [connection, pendingBatch] = await Promise.all([
    getWhatnotConnection(config, scope.connectionScopeKey),
    getLatestPendingWhatnotImportBatch(config, scope.partitionKey)
  ]);
  return {
    configured: parseWhatnotConfigured(config),
    connected: !!connection && connection.status === "active",
    displayName: connection?.externalDisplayName ?? "",
    externalAccountId: connection?.externalAccountId ?? "",
    scopes: Array.isArray(connection?.scopes) ? connection!.scopes : [],
    lastSyncedAt: connection?.lastSyncedAt ?? null,
    pendingReviewCount: pendingBatch?.rows.length ?? 0,
    pendingBatchId: pendingBatch?.batchId ?? null
  };
}

export async function createWhatnotConnectUrlForActor(
  config: ApiConfig,
  actorUserId: string,
  workspaceId?: string,
  appReturnUrl?: string
): Promise<string> {
  if (!parseWhatnotConfigured(config)) {
    throw new HttpError(503, "Whatnot integration is not configured.");
  }
  const scope = await resolveWhatnotScope(config, actorUserId, workspaceId, Boolean(workspaceId));
  const validatedAppReturnUrl = normalizeValidatedAppReturnUrl(config, appReturnUrl);
  const state = createOAuthStateToken();
  const now = new Date().toISOString();
  await createWhatnotOAuthState(config, {
    provider: "whatnot",
    state,
    scopeKey: scope.connectionScopeKey,
    scopeType: scope.scopeType,
    scopeId: scope.scopeId,
    appReturnUrl: validatedAppReturnUrl,
    createdByUserId: actorUserId,
    expiresAt: new Date(Date.now() + WHATNOT_OAUTH_STATE_TTL_MS).toISOString(),
    createdAt: now,
    updatedAt: now
  });
  return buildWhatnotAuthorizeUrl(config, state);
}

async function handleWhatnotOAuthError(
  config: ApiConfig,
  input: { state?: string; error: string; errorDescription?: string }
): Promise<{ redirectUrl: string }> {
  let callbackScopeType: "user" | "workspace" = "user";
  let callbackAppReturnUrl: string | undefined;
  const pendingState = normalizeId(input.state);
  if (pendingState) {
    try {
      const oauthState = await createOrConsumeValidOAuthState(config, pendingState);
      callbackScopeType = oauthState.scopeType;
      callbackAppReturnUrl = oauthState.appReturnUrl;
    } catch (error) {
      reportRecoverableError("whatnot.oauth.read-callback-state", error);
    }
  }
  return {
    redirectUrl: resolveWhatnotAppCallbackUrl(
      config,
      "error",
      callbackScopeType,
      input.errorDescription || input.error,
      callbackAppReturnUrl
    )
  };
}

export async function handleWhatnotOAuthCallback(
  config: ApiConfig,
  input: {
    code?: string;
    state?: string;
    error?: string;
    errorDescription?: string;
  }
): Promise<{ redirectUrl: string }> {
  if (input.error) {
    return await handleWhatnotOAuthError(config, { ...input, error: input.error });
  }

  const state = normalizeId(input.state);
  const code = normalizeId(input.code);
  if (!state || !code) {
    throw new HttpError(400, "Whatnot OAuth callback is missing required parameters.");
  }

  const oauthState = await createOrConsumeValidOAuthState(config, state);
  if (oauthState.scopeType === "workspace") {
    const authorizedScope = await resolveWhatnotScope(
      config,
      oauthState.createdByUserId,
      oauthState.scopeId,
      true
    );
    if (authorizedScope.connectionScopeKey !== oauthState.scopeKey) {
      throw new HttpError(403, "Workspace authorization changed during Whatnot connection.");
    }
  }
  const tokens = await exchangeWhatnotAuthorizationCode(config, code);
  let liveIdentity: { sellerId: string; displayName: string } | undefined;
  if (isLiveEnabledForScope(config, oauthState.scopeKey)) {
    try {
      liveIdentity = await fetchLiveSellerIdentity(config, tokens.accessToken);
    } catch (error) {
      reportRecoverableError("whatnot.oauth.live-identity", error);
    }
  }
  const identity = await resolveCallbackIdentity(config, oauthState.scopeKey, tokens.accessToken, liveIdentity);
  await upsertWhatnotConnection(config, {
    id: "",
    docType: "whatnot_connection",
    userId: oauthState.scopeKey,
    scopeKey: oauthState.scopeKey,
    scopeType: oauthState.scopeType,
    scopeId: oauthState.scopeId,
    provider: "whatnot",
    externalAccountId: identity.externalAccountId,
    ...(liveIdentity ? { liveSellerId: liveIdentity.sellerId } : {}),
    externalDisplayName: identity.externalDisplayName,
    scopes: tokens.scopes,
    accessTokenCiphertext: tokens.accessToken,
    refreshTokenCiphertext: tokens.refreshToken,
    tokenExpiresAt: tokens.tokenExpiresAt,
    connectedByUserId: oauthState.createdByUserId,
    updatedAt: new Date().toISOString(),
    status: "active"
  });

  if (liveIdentity) {
    await markLiveScopeActivated(config, oauthState.scopeKey, config.whatnotLiveStartAt!);
  }

  return {
    redirectUrl: resolveWhatnotAppCallbackUrl(
      config,
      "connected",
      oauthState.scopeType,
      undefined,
      oauthState.appReturnUrl
    )
  };
}

async function resolveCallbackIdentity(
  config: ApiConfig,
  scopeKey: string,
  accessToken: string,
  liveIdentity: { sellerId: string; displayName: string } | undefined
): Promise<{ externalAccountId: string; externalDisplayName: string }> {
  let identity: { externalAccountId: string; externalDisplayName: string };
  try {
    identity = await fetchWhatnotSellerIdentity(config, accessToken);
  } catch (error) {
    if (!liveIdentity) throw error;
    reportRecoverableError("whatnot.oauth.legacy-identity", error);
    const previous = await getWhatnotConnection(config, scopeKey);
    identity = {
      externalAccountId: previous?.liveSellerId === liveIdentity.sellerId && previous.externalAccountId
        ? previous.externalAccountId : liveIdentity.sellerId,
      externalDisplayName: liveIdentity.displayName
    };
  }
  return identity;
}

export async function disconnectWhatnotForActor(
  config: ApiConfig,
  actorUserId: string,
  workspaceId?: string
): Promise<void> {
  const scope = await resolveWhatnotScope(config, actorUserId, workspaceId, Boolean(workspaceId));
  await deleteWhatnotConnection(config, scope.connectionScopeKey);
}

export async function getWhatnotReviewBatchForActor(
  config: ApiConfig,
  actorUserId: string,
  workspaceId?: string,
  batchId?: string
): Promise<WhatnotImportBatchDocument | null> {
  const scope = await resolveWhatnotScope(config, actorUserId, workspaceId, false);
  const normalizedBatchId = normalizeId(batchId);
  if (normalizedBatchId) {
    return getWhatnotImportBatch(config, scope.partitionKey, normalizedBatchId);
  }
  return getLatestPendingWhatnotImportBatch(config, scope.partitionKey);
}
