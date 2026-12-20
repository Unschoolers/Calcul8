import type { RequestListener } from "node:http";
import { isAuthorizedInternalPublisher } from "./realtime-auth.js";
import { JsonBodyError, readJsonBody, writeJson } from "./realtime-helpers.js";
import { PayloadValidationError, parsePublishRequestBody, parseRoomCountRequestBody } from "./realtime-payloads.js";
import type { RealtimeRoomStore } from "./realtime-room-store.js";

type RealtimeHttpOptions = {
  roomStore: RealtimeRoomStore;
  allowedOrigins: string[];
  internalApiKey: string | undefined;
  tokenSecret: string | undefined;
  allowUnauthenticatedSubscribe: boolean;
  maxJsonBodyBytes: number;
};

export function createRealtimeHttpHandler({
  roomStore, allowedOrigins, internalApiKey, tokenSecret, allowUnauthenticatedSubscribe, maxJsonBodyBytes
}: RealtimeHttpOptions): RequestListener {
  return async (request, response) => {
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

        const delivered = broadcastPublish(roomStore, publishPayload);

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
  };
}

function writeRequestError(response: Parameters<typeof writeJson>[0], error: unknown): void {
  if (error instanceof JsonBodyError || error instanceof PayloadValidationError) {
    writeJson(response, error.statusCode, { error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : "Unexpected error.";
  writeJson(response, 500, { error: message });
}

function broadcastPublish(roomStore: RealtimeRoomStore, payload: ReturnType<typeof parsePublishRequestBody>): number {
  let delivered = 0;
  for (const room of payload.rooms) {
    delivered += roomStore.broadcastToRoom({ room, eventType: payload.eventType, data: payload.data });
  }
  return delivered;
}
