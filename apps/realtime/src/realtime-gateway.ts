import { createServer, type Server } from "node:http";
import { WebSocketServer } from "ws";
import { normalizeOptionalString, normalizeMaxBufferedBytes } from "./realtime-helpers.js";
import { RealtimeRoomStore } from "./realtime-room-store.js";
import { RealtimeClientController } from "./realtime-client-controller.js";
import { createRealtimeHttpHandler } from "./realtime-http.js";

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
  const clients = new RealtimeClientController({
    roomStore, tokenSecret, allowUnauthenticatedSubscribe, maxBufferedBytes
  });
  const server = createServer(createRealtimeHttpHandler({
    roomStore, allowedOrigins, internalApiKey, tokenSecret, allowUnauthenticatedSubscribe, maxJsonBodyBytes
  }));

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

  websocketServer.on("connection", (socket, request) => clients.connect(socket, request));
  const heartbeatIntervalId = setInterval(() => clients.heartbeat(), heartbeatMs);
  heartbeatIntervalId.unref();

  async function close(): Promise<void> {
    clearInterval(heartbeatIntervalId);
    for (const state of Array.from(roomStore.allClients())) {
      state.socket.terminate();
      clients.disconnectClient(state);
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

  return { server, websocketServer, close };
}
