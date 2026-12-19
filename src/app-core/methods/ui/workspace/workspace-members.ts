import type { WorkspaceMembershipContext } from "../../../context/workspace.ts";
import type { WorkspaceMember } from "../../../../types/app.ts";
import { hasAuthSignal } from "../../../auth/index.ts";
import { fetchAuthenticatedApiResponse, isApiRequestAborted, resolveApiBaseUrl } from "../common/shared.ts";
import { parseApiErrorMessage } from "../../../shared/api-error-message.ts";
import { translateAppMessage } from "../../../i18n/index.ts";

type WorkspaceMembersResponse = {
  memberships?: unknown;
};

export function normalizeWorkspaceMember(value: unknown): WorkspaceMember | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    userId?: unknown;
    workspaceId?: unknown;
    role?: unknown;
    status?: unknown;
    updatedAt?: unknown;
    displayName?: unknown;
    photoUrl?: unknown;
  };
  const userId = String(candidate.userId ?? "").trim();
  const workspaceId = String(candidate.workspaceId ?? "").trim();
  const role = candidate.role === "owner" ? "owner" : candidate.role === "member" ? "member" : null;
  const status = candidate.status === "disabled" || candidate.status === "removed" ? candidate.status : "active";
  const updatedAt = String(candidate.updatedAt ?? "").trim();
  if (!userId || !workspaceId || !role || !updatedAt) {
    return null;
  }

  return {
    userId,
    workspaceId,
    role,
    status,
    updatedAt,
    displayName: typeof candidate.displayName === "string" && candidate.displayName.trim()
      ? candidate.displayName.trim()
      : undefined,
    photoUrl: typeof candidate.photoUrl === "string" && candidate.photoUrl.trim()
      ? candidate.photoUrl.trim()
      : undefined
  };
}

export function normalizeWorkspaceMembers(value: unknown): WorkspaceMember[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => normalizeWorkspaceMember(entry))
    .filter((entry): entry is WorkspaceMember => entry != null);
}

export function getTransferCandidates(
  app: Pick<WorkspaceMembershipContext, "workspaceMembers">
): WorkspaceMember[] {
  return app.workspaceMembers.filter(
    (member) => member.status === "active" && member.role === "member"
  );
}

export function upsertWorkspaceMembersState(
  app: Pick<WorkspaceMembershipContext, "workspaceMembers" | "leaveWorkspaceTransferMemberUserId">,
  members: WorkspaceMember[]
): void {
  app.workspaceMembers = members;
  app.leaveWorkspaceTransferMemberUserId = getTransferCandidates(app)[0]?.userId ?? "";
}

export async function loadWorkspaceMembers(
  app: WorkspaceMembershipContext,
  options: {
    resetBeforeLoad?: boolean;
    setLoadingState?: boolean;
    expireAuthOn401?: boolean;
  } = {}
): Promise<boolean> {
  const activeWorkspaceId = String(app.activeWorkspaceId ?? "").trim();
  if (!activeWorkspaceId) {
    return false;
  }

  if (options.resetBeforeLoad) {
    app.workspaceMembers = [];
  }

  if (options.setLoadingState) {
    app.isWorkspaceMembersLoading = true;
  }

  try {
    const baseUrl = resolveApiBaseUrl();
    if (!baseUrl) {
      app.notify(translateAppMessage(app.preferredLanguage, "workspaceApiUnavailableNotice"), "warning");
      return false;
    }

    if (!hasAuthSignal()) {
      app.notify(translateAppMessage(app.preferredLanguage, "workspaceSignInRequiredNotice"), "warning");
      return false;
    }

    const response = await fetchAuthenticatedApiResponse(app, `/workspaces/${encodeURIComponent(activeWorkspaceId)}/members`, {
      method: "GET"
    }, {
      expireAuthOn401: options.expireAuthOn401
    });

    if (response.status === 401) {
      app.notify(translateAppMessage(app.preferredLanguage, "workspaceSignInExpiredNotice"), "warning");
      return false;
    }

    if (!response.ok) return await handleMembersError(app, response);

    let body: unknown = null;
    try {
      body = await response.json();
    } catch (error) {
      if (isApiRequestAborted(error)) return false;
      body = null;
    }

    upsertWorkspaceMembersState(app, normalizeWorkspaceMembers((body as WorkspaceMembersResponse | null)?.memberships));
    return true;
  } finally {
    if (options.setLoadingState) {
      app.isWorkspaceMembersLoading = false;
    }
  }
}

export function getWorkspaceMemberPresenceStateFromApp(
  app: Pick<WorkspaceMembershipContext, "workspacePresenceByUserId" | "workspaceRealtimeStatus" | "googleProfileUserId">,
  member: Pick<WorkspaceMember, "userId">
): "online" | "recent" | "offline" {
  const memberUserId = String(member.userId || "").trim();
  const presence = app.workspacePresenceByUserId[memberUserId];
  if (!presence) {
    const currentUserId = String(app.googleProfileUserId || "").trim();
    if (currentUserId && currentUserId === memberUserId && app.workspaceRealtimeStatus === "connected") {
      return "online";
    }
    return "offline";
  }
  if (presence.isOnline) return "online";

  const lastSeenAtMs = Date.parse(String(presence.lastSeenAt || ""));
  if (Number.isFinite(lastSeenAtMs) && (Date.now() - lastSeenAtMs) <= 10 * 60 * 1000) {
    return "recent";
  }

  return "offline";
}

export function formatRelativeLastSeen(lastSeenAt: string | undefined, preferredLanguage = "en"): string {
  const lastSeenAtMs = Date.parse(String(lastSeenAt || ""));
  if (!Number.isFinite(lastSeenAtMs)) {
    return translateAppMessage(preferredLanguage, "workspacePresenceOffline");
  }

  const elapsedMs = Math.max(0, Date.now() - lastSeenAtMs);
  if (elapsedMs < 60_000) {
    return translateAppMessage(preferredLanguage, "workspacePresenceJustNow");
  }

  const elapsedMinutes = Math.round(elapsedMs / 60_000);
  if (elapsedMinutes < 60) {
    return translateAppMessage(preferredLanguage, "workspacePresenceMinutesAgo", { count: elapsedMinutes });
  }

  const elapsedHours = Math.round(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return translateAppMessage(preferredLanguage, "workspacePresenceHoursAgo", { count: elapsedHours });
  }

  const elapsedDays = Math.round(elapsedHours / 24);
  return translateAppMessage(preferredLanguage, "workspacePresenceDaysAgo", { count: elapsedDays });
}

async function handleMembersError(app: WorkspaceMembershipContext, response: Response): Promise<false> {
  try {
    app.notify(await parseApiErrorMessage(
      response,
      translateAppMessage(app.preferredLanguage, "workspaceMembersLoadFailedNotice")
    ), "error");
  } catch (error) {
    if (isApiRequestAborted(error)) return false;
    throw error;
  }
  return false;
}
