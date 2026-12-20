import type { WorkspaceScopeMethodContext, WorkspaceScopeMethodImplementation } from "../../../context/workspace.ts";
import { createSyncPayload } from "../sync/sync-payload.ts";
import { runCloudSyncPush } from "../sync/sync-service.ts";
import { resolveApiBaseUrl } from "../common/shared.ts";
import { translateAppMessage } from "../../../i18n/index.ts";
import { loadWorkspaceMembers } from "./workspace-members.ts";
import {
  applyWorkspaceScope,
  normalizeWorkspaceSummaries,
  type WorkspaceCreateResponse,
  type WorkspaceListResponse
} from "./workspace-ui-helpers.ts";
import { fetchWorkspaceJson, getGoogleIdToken } from "./workspace-api.ts";

function createWorkspaceIdempotencyKey(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return randomUuid;
  return `workspace-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

async function seedCreatedWorkspace(app: WorkspaceScopeMethodContext, baseUrl: string, createdWorkspaceId: string): Promise<boolean> {
  const seedPayload = createSyncPayload({
    lots: app.lots,
    currentLotId: app.currentLotId,
    wheelConfigs: app.wheelConfigs,
    activeWheelConfigId: app.activeWheelConfigId,
    systemPricingDefaults: app.systemPricingDefaults,
    workspaceId: createdWorkspaceId
  });

  const seedOutcome = await runCloudSyncPush(
    app,
    true,
    {
      resolveApiBaseUrl: () => baseUrl,
      createSyncPayload: () => seedPayload,
      hasStorageItem: () => true
    },
    {
      scopeOverride: {
        scopeType: "workspace",
        workspaceId: createdWorkspaceId
      },
      treatConflictAsSuccess: true
    }
  );

  if (seedOutcome.kind === "failure" && !seedOutcome.cloudConfirmed) {
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceSeedFailedNotice"), "error");
    return false;
  }
  if (seedOutcome.kind === "skipped") {
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceSeedSkippedNotice"), "warning");
    return false;
  }
  if (seedOutcome.kind === "failure" && seedOutcome.cloudConfirmed) {
    app.notify(translateAppMessage(app.preferredLanguage, "workspaceSeedMetadataNotSavedNotice"), "warning");
  }

  return true;
}

export const uiWorkspaceScopeMethods = {
  async refreshWorkspaces(): Promise<boolean> {
    const googleIdToken = getGoogleIdToken();
    if (!googleIdToken) {
      this.availableWorkspaces = [];
      return false;
    }

    this.isWorkspaceLoading = true;
    try {
      const result = await fetchWorkspaceJson(
        this,
        "/workspaces/me",
        { method: "GET" },
        translateAppMessage(this.preferredLanguage, "workspaceLoadWorkspacesFailedNotice")
      );
      if (!result.ok) return false;

      const body = result.body as WorkspaceListResponse;
      this.availableWorkspaces = normalizeWorkspaceSummaries(body.workspaces);

      if (
        this.activeScopeType === "workspace" &&
        (!this.activeWorkspaceId ||
          !this.availableWorkspaces.some((workspace) => workspace.workspaceId === this.activeWorkspaceId))
      ) {
        await applyWorkspaceScope(this, "personal", null, {
          pullFromCloud: false,
          getGoogleIdToken
        });
      } else if (this.activeScopeType === "workspace" && this.activeWorkspaceId) {
        void loadWorkspaceMembers(this, {
          setLoadingState: false,
          expireAuthOn401: false
        });
      }
      return true;
    } finally {
      this.isWorkspaceLoading = false;
    }
  },

  async switchToPersonalWorkspace(): Promise<void> {
    this.isWorkspaceLoading = true;
    try {
      await applyWorkspaceScope(this, "personal", null, { getGoogleIdToken });
    } finally {
      this.isWorkspaceLoading = false;
    }
  },

  async switchToWorkspace(workspaceId: string): Promise<void> {
    const normalizedWorkspaceId = String(workspaceId || "").trim();
    if (!normalizedWorkspaceId) return;

    if (!this.availableWorkspaces.some((workspace) => workspace.workspaceId === normalizedWorkspaceId)) {
      await this.refreshWorkspaces();
      if (!this.availableWorkspaces.some((workspace) => workspace.workspaceId === normalizedWorkspaceId)) {
        this.notify(translateAppMessage(this.preferredLanguage, "workspaceSwitchUnavailableNotice"), "warning");
        return;
      }
    }

    this.isWorkspaceLoading = true;
    try {
      await applyWorkspaceScope(this, "workspace", normalizedWorkspaceId, { getGoogleIdToken });
      await loadWorkspaceMembers(this, {
        setLoadingState: false,
        expireAuthOn401: false
      });
    } finally {
      this.isWorkspaceLoading = false;
    }
  },

  async createWorkspace(): Promise<void> {
    if (this.isCreatingWorkspace) return;
    if (this.activeScopeType !== "personal") {
      this.notify(translateAppMessage(this.preferredLanguage, "workspaceCreateFromPersonalNotice"), "warning");
      return;
    }

    const name = String(this.newWorkspaceName || "").trim();
    if (!name) {
      this.notify(translateAppMessage(this.preferredLanguage, "workspaceCreateNameRequiredNotice"), "warning");
      return;
    }

    const baseUrl = resolveApiBaseUrl();
    const googleIdToken = getGoogleIdToken();
    if (!baseUrl) {
      this.notify(translateAppMessage(this.preferredLanguage, "workspaceApiUnavailableNotice"), "warning");
      return;
    }
    if (!googleIdToken) {
      this.notify(translateAppMessage(this.preferredLanguage, "workspaceSignInRequiredNotice"), "warning");
      return;
    }

    if (!this.newWorkspaceIdempotencyKey || this.newWorkspaceIdempotencyName !== name) {
      this.newWorkspaceIdempotencyKey = createWorkspaceIdempotencyKey();
      this.newWorkspaceIdempotencyName = name;
    }
    const idempotencyKey = this.newWorkspaceIdempotencyKey;

    this.isCreatingWorkspace = true;
    try {
      const createResult = await fetchWorkspaceJson(
        this,
        "/workspaces",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            name,
            idempotencyKey
          })
        },
        translateAppMessage(this.preferredLanguage, "workspaceCreateFailedNotice"),
        {
          errorMessagesByCode: {
            OPERATION_IN_PROGRESS: translateAppMessage(this.preferredLanguage, "workspaceCreateInProgressNotice"),
            IDEMPOTENCY_MISMATCH: translateAppMessage(this.preferredLanguage, "workspaceCreateMismatchNotice"),
            RECOVERY_CONFLICT: translateAppMessage(this.preferredLanguage, "workspaceCreateRecoveryConflictNotice")
          },
          retryUnsafeMethods: true
        }
      );
      if (!createResult.ok) return;

      const createBody = createResult.body as WorkspaceCreateResponse;
      const createdWorkspaceId = String(createBody.workspace?.workspaceId ?? "").trim();
      if (!createdWorkspaceId) {
        this.notify(translateAppMessage(this.preferredLanguage, "workspaceCreateNoIdNotice"), "warning");
        return;
      }
      if (!await seedCreatedWorkspace(this, baseUrl, createdWorkspaceId)) return;

      this.newWorkspaceName = "";
      this.newWorkspaceIdempotencyKey = "";
      this.newWorkspaceIdempotencyName = "";
      this.showCreateWorkspaceModal = false;

      await this.refreshWorkspaces();
      await this.switchToWorkspace(createdWorkspaceId);
      this.notify(translateAppMessage(this.preferredLanguage, "workspaceCreatedNotice"), "success");
    } finally {
      this.isCreatingWorkspace = false;
    }
  },

  async handleWorkspaceAccessLost(workspaceId?: string): Promise<void> {
    const lostWorkspaceId = String(workspaceId ?? this.activeWorkspaceId ?? "").trim();
    const refreshResult = await this.refreshWorkspaces();

    if (!lostWorkspaceId) return;
    if (refreshResult !== false && this.availableWorkspaces.some((workspace) => workspace.workspaceId === lostWorkspaceId)) {
      return;
    }

    this.availableWorkspaces = this.availableWorkspaces.filter((workspace) => workspace.workspaceId !== lostWorkspaceId);

    if (this.activeScopeType === "workspace" && this.activeWorkspaceId === lostWorkspaceId) {
      await applyWorkspaceScope(this, "personal", null, { getGoogleIdToken });
    }

    this.notify(translateAppMessage(this.preferredLanguage, "workspaceAccessLostNotice"), "warning");
  }
} satisfies WorkspaceScopeMethodImplementation;
