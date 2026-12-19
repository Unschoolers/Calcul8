import { createServer, type Server } from "node:http";
import { WebSocketServer } from "ws";
import { getAuthorizedSubscribePayload, isAuthorizedInternalPublisher } from "./realtime-auth.js";
import {
  type ClientState,
  JsonBodyError,
  getQueryToken,
  normalizeOptionalString,
  normalizeMaxBufferedBytes,
  readJsonBody,
  sendJson,
  writeJson
} from "./realtime-helpers.js";
import {
  PayloadValidationError,
  parseClientMessage,
  parsePublishRequestBody,
  parseRoomCountRequestBody
} from "./realtime-payloads.js";
import { WorkspacePresenceStore } from "./realtime-presence-store.js";
import { RealtimeRoomStore } from "./realtime-room-store.js";
import {
  parseWorkspacePresenceRealtimeRoom
} from "./workspace-realtime-rooms.js";

export type RealtimeGatewayOptions = {
  allowedOrigins?: string[];
  internalApiKey?: string;
  tokenSecret?: string;
  allowUnauthenticatedSubscribe?: boolean;
  heartbeatMs?: number;
  maxJsonBodyBytes?: number;
  maxWebSocketPayloadBytes?: number;
  maxBufferedBytes?: number;
};

export type RealtimeGateway = {
  server: Server;
  websocketServer: WebSocketServer;
  close: () => Promise<void>;
};

export function createRealtimeGateway(options: RealtimeGatewayOptions = {}): RealtimeGateway {
  const allowedOrigins = options.allowedOrigins ?? [];
  const internalApiKey = normalizeOptionalString(options.internalApiKey);
  const tokenSecret = normalizeOptionalString(options.tokenSecret);
  const allowUnauthenticatedSubscribe = options.allowUnauthenticatedSubscribe ?? false;
  const heartbeatMs = options.heartbeatMs ?? 30000;
  const maxJsonBodyBytes = options.maxJsonBodyBytes ?? 1024 * 1024;
  const maxWebSocketPayloadBytes = options.maxWebSocketPayloadBytes ?? 64 * 1024;
  const maxBufferedBytes = normalizeMaxBufferedBytes(options.maxBufferedBytes);

  const roomStore = new RealtimeRoomStore({ maxBufferedBytes });
  const presenceStore = new WorkspacePresenceStore();
  const authorizationTimers = new Map<ClientState, ReturnType<typeof setTimeout>>();

  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/healthz") {
        writeJson(response, 200, {
          ok: true,
          clients: roomStore.clientCount,
          rooms: roomStore.roomCount,
          auth: {
            allowedOrigins: allowedOrigins.length,
            allowUnauthenticatedSubscribe,
            hasInternalApiKey: Boolean(internalApiKey),
            hasTokenSecret: Boolean(tokenSecret)
          }
        });
        return;
      }

      if (request.method === "POST" && request.url === "/internal/publish") {
        if (!isAuthorizedInternalPublisher(request, internalApiKey)) {
          writeJson(response, 401, { error: "Unauthorized publish request." });
          return;
        }

        const body = await readJsonBody(request, { maxBytes: maxJsonBodyBytes });
        const publishPayload = parsePublishRequestBody(body);

        const delivered = broadcastPublish(publishPayload);

        writeJson(response, 200, {
          ok: true,
          delivered,
          rooms: publishPayload.rooms
        });
        return;
      }

      if (request.method === "POST" && request.url === "/internal/room-count") {
        if (!isAuthorizedInternalPublisher(request, internalApiKey)) {
          writeJson(response, 401, { error: "Unauthorized room count request." });
          return;
        }

        const body = await readJsonBody(request, { maxBytes: maxJsonBodyBytes });
        const { room } = parseRoomCountRequestBody(body);

        writeJson(response, 200, {
          ok: true,
          room,
          count: roomStore.getRoomMemberCount(room)
        });
        return;
      }

      writeJson(response, 404, { error: "Not found." });
    } catch (error) {
      writeRequestError(response, error);
    }
  });

  function writeRequestError(response: Parameters<typeof writeJson>[0], error: unknown): void {
    if (error instanceof JsonBodyError || error instanceof PayloadValidationError) {
      writeJson(response, error.statusCode, { error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : "Unexpected error.";
    writeJson(response, 500, { error: message });
  }

  function broadcastPublish(payload: ReturnType<typeof parsePublishRequestBody>): number {
    let delivered = 0;
    for (const room of payload.rooms) {
      delivered += roomStore.broadcastToRoom({ room, eventType: payload.eventType, data: payload.data });
    }
    return delivered;
  }

  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: maxWebSocketPayloadBytes
  });

  server.on("upgrade", (request, socket, head) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (url.pathname !== "/socket") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      if (allowedOrigins.length > 0) {
        const requestOrigin = normalizeOptionalString(request.headers.origin);
        if (!requestOrigin || !allowedOrigins.includes(requestOrigin)) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
      }

      websocketServer.handleUpgrade(request, socket, head, (websocket) => {
        websocketServer.emit("connection", websocket, request);
      });
    } catch {
      socket.destroy();
    }
  });

  websocketServer.on("connection", (socket, request) => {
    const state = roomStore.addClient(socket);
    const queryToken = getQueryToken(request);

    socket.on("pong", () => {
      if (!roomStore.hasClient(state)) return;
      state.isAlive = true;
      presenceStore.refreshClientLastSeen(state);
    });

    socket.on("message", (raw) => {
      handleClientMessage(state, raw.toString("utf8"), queryToken);
    });

    socket.on("close", () => {
      disconnectClient(state);
    });

    socket.on("error", () => {
      disconnectClient(state);
    });

    sendClientJson(state, {
      type: "connected",
      clientId: state.id
    });
  });

  const heartbeatIntervalId = setInterval(() => {
    for (const state of roomStore.allClients()) {
      if (!state.isAlive) {
        state.socket.terminate();
        disconnectClient(state);
        continue;
      }

      state.isAlive = false;
      state.socket.ping();
    }
  }, heartbeatMs);

  heartbeatIntervalId.unref();

  async function close(): Promise<void> {
    clearInterval(heartbeatIntervalId);
    for (const state of Array.from(roomStore.allClients())) {
      state.socket.terminate();
      disconnectClient(state);
    }

    await new Promise<void>((resolve) => {
      websocketServer.close(() => resolve());
    });

    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  function handleClientMessage(state: ClientState, rawMessage: string, queryToken: string | undefined): void {
    if (!roomStore.hasClient(state)) return;
    const message = parseClientMessage(rawMessage);

    if (message.type === "ping") {
      sendClientJson(state, { type: "pong" });
      return;
    }

    if (message.type === "unsubscribe") {
      const rooms = message.rooms ?? Array.from(state.rooms);
      for (const room of rooms) roomStore.removeClientFromRoom(state, room);
      sendClientJson(state, { type: "unsubscribed", rooms });
      syncClientPresenceState(state);
      return;
    }

    if (message.type === "error") {
      sendClientJson(state, { type: "error", message: message.message });
      return;
    }

    const token = message.token ?? queryToken;
    const authorizedPayload = getAuthorizedSubscribePayload({
      requestedRooms: message.rooms,
      token,
      tokenSecret,
      allowUnauthenticatedSubscribe
    });
    if (!authorizedPayload) {
      sendClientJson(state, { type: "error", message: "Subscribe request is not authorized." });
      return;
    }

    if (authorizedPayload.exp != null) {
      // A token for another room must not extend existing room authorizations.
      state.authorizationExpiresAt = Math.min(
        state.authorizationExpiresAt ?? Infinity, authorizedPayload.exp * 1000
      );
      clearTimeout(authorizationTimers.get(state));
      const timer = setTimeout(() => {
        disconnectClient(state);
        state.socket.close(4003, "realtime-authorization-expired");
      }, Math.max(0, Math.min(2147483647, state.authorizationExpiresAt - Date.now())));
      timer.unref();
      authorizationTimers.set(state, timer);
    }

    if (authorizedPayload.userId) {
      state.userId = authorizedPayload.userId;
    }

    for (const room of message.rooms) roomStore.addClientToRoom(state, room);
    sendClientJson(state, { type: "subscribed", rooms: message.rooms });
    syncClientPresenceState(state);
    for (const room of message.rooms) {
      const workspaceId = parseWorkspacePresenceRealtimeRoom(room);
      if (workspaceId) {
        presenceStore.sendWorkspacePresenceSnapshot(state.socket, workspaceId, maxBufferedBytes);
      }
    }
  }

  function disconnectClient(state: ClientState): void {
    clearTimeout(authorizationTimers.get(state));
    authorizationTimers.delete(state);
    if (roomStore.disconnectClient(state)) {
      syncClientPresenceState(state);
    }
  }

  function sendClientJson(state: ClientState, body: unknown): void {
    sendJson(state.socket, body, maxBufferedBytes);
  }

  function syncClientPresenceState(state: ClientState): void {
    for (const workspaceId of presenceStore.syncClientPresenceState(state, roomStore)) {
      roomStore.broadcastToRoom(presenceStore.buildWorkspacePresenceEvent(workspaceId));
    }
  }

  return {
    server,
    websocketServer,
    close
  };
}
