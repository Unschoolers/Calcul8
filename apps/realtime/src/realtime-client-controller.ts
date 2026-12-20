import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { getAuthorizedSubscribePayload } from "./realtime-auth.js";
import { getQueryToken, sendJson, type ClientState } from "./realtime-helpers.js";
import { parseClientMessage } from "./realtime-payloads.js";
import { WorkspacePresenceStore } from "./realtime-presence-store.js";
import type { RealtimeRoomStore } from "./realtime-room-store.js";
import { parseWorkspacePresenceRealtimeRoom } from "./workspace-realtime-rooms.js";

type ClientControllerOptions = {
  roomStore: RealtimeRoomStore;
  tokenSecret: string | undefined;
  allowUnauthenticatedSubscribe: boolean;
  maxBufferedBytes: number;
};

export class RealtimeClientController {
  private readonly presenceStore = new WorkspacePresenceStore();
  private readonly authorizationTimers = new Map<ClientState, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: ClientControllerOptions) {}

  connect(socket: WebSocket, request: IncomingMessage): void {
    const state = this.options.roomStore.addClient(socket);
    const queryToken = getQueryToken(request);

    socket.on("pong", () => {
      if (!this.options.roomStore.hasClient(state)) return;
      state.isAlive = true;
      this.presenceStore.refreshClientLastSeen(state);
    });

    socket.on("message", (raw) => {
      this.handleClientMessage(state, raw.toString("utf8"), queryToken);
    });

    socket.on("close", () => {
      this.disconnectClient(state);
    });

    socket.on("error", () => {
      this.disconnectClient(state);
    });

    this.sendClientJson(state, {
      type: "connected",
      clientId: state.id
    });
  }

  heartbeat(): void {
    for (const state of this.options.roomStore.allClients()) {
      if (!state.isAlive) {
        state.socket.terminate();
        this.disconnectClient(state);
        continue;
      }

      state.isAlive = false;
      state.socket.ping();
    }
  }

  private handleClientMessage(state: ClientState, rawMessage: string, queryToken: string | undefined): void {
    if (!this.options.roomStore.hasClient(state)) return;
    const message = parseClientMessage(rawMessage);

    if (message.type === "ping") {
      this.sendClientJson(state, { type: "pong" });
      return;
    }

    if (message.type === "unsubscribe") {
      const rooms = message.rooms ?? Array.from(state.rooms);
      for (const room of rooms) this.options.roomStore.removeClientFromRoom(state, room);
      this.sendClientJson(state, { type: "unsubscribed", rooms });
      this.syncClientPresenceState(state);
      return;
    }

    if (message.type === "error") {
      this.sendClientJson(state, { type: "error", message: message.message });
      return;
    }

    const token = message.token ?? queryToken;
    const authorizedPayload = getAuthorizedSubscribePayload({
      requestedRooms: message.rooms,
      token,
      tokenSecret: this.options.tokenSecret,
      allowUnauthenticatedSubscribe: this.options.allowUnauthenticatedSubscribe
    });
    if (!authorizedPayload) {
      this.sendClientJson(state, { type: "error", message: "Subscribe request is not authorized." });
      return;
    }

    if (authorizedPayload.exp != null) {
      // A token for another room must not extend existing room authorizations.
      state.authorizationExpiresAt = Math.min(
        state.authorizationExpiresAt ?? Infinity, authorizedPayload.exp * 1000
      );
      clearTimeout(this.authorizationTimers.get(state));
      const timer = setTimeout(() => {
        this.disconnectClient(state);
        state.socket.close(4003, "realtime-authorization-expired");
      }, Math.max(0, Math.min(2147483647, state.authorizationExpiresAt - Date.now())));
      timer.unref();
      this.authorizationTimers.set(state, timer);
    }

    if (authorizedPayload.userId) {
      state.userId = authorizedPayload.userId;
    }

    for (const room of message.rooms) this.options.roomStore.addClientToRoom(state, room);
    this.sendClientJson(state, { type: "subscribed", rooms: message.rooms });
    this.syncClientPresenceState(state);
    for (const room of message.rooms) {
      const workspaceId = parseWorkspacePresenceRealtimeRoom(room);
      if (workspaceId) {
        this.presenceStore.sendWorkspacePresenceSnapshot(state.socket, workspaceId, this.options.maxBufferedBytes);
      }
    }
  }

  disconnectClient(state: ClientState): void {
    clearTimeout(this.authorizationTimers.get(state));
    this.authorizationTimers.delete(state);
    if (this.options.roomStore.disconnectClient(state)) {
      this.syncClientPresenceState(state);
    }
  }

  private sendClientJson(state: ClientState, body: unknown): void {
    sendJson(state.socket, body, this.options.maxBufferedBytes);
  }

  private syncClientPresenceState(state: ClientState): void {
    for (const workspaceId of this.presenceStore.syncClientPresenceState(state, this.options.roomStore)) {
      this.options.roomStore.broadcastToRoom(this.presenceStore.buildWorkspacePresenceEvent(workspaceId));
    }
  }
}
