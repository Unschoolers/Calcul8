import { app, type HttpRequest, type InvocationContext } from "@azure/functions";
import { HttpError } from "../lib/auth";
import { googleBearerAuthProvider } from "../lib/auth/providers/google";
import { executeHttpHandler, jsonResponse } from "../lib/http";
import { changeProgress, initializeProgress, readProgress } from "../features/trackforge/repository";
import { claimReward, equipPaint, object, publicProgress, refreshProgress } from "../features/trackforge/progress";
import type { ApiConfig } from "../types";

type Action = "inventory" | "initialize" | "claim" | "paint";
async function gameUser(request: HttpRequest, config: ApiConfig): Promise<string> {
  if (process.env.TRACKFORGE_ENABLED !== "true") throw new HttpError(404, "Not found.");
  const clientId = process.env.TRACKFORGE_GOOGLE_CLIENT_ID?.trim();
  if (!clientId || clientId === config.googleClientId) throw new HttpError(503, "Track Forge identity is not configured.");
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  if (!match || match[1].length > 8192) throw new HttpError(401, "Google sign-in required.");
  // Dedicated Google audience, no ambient WhatFees session cookie, no CSRF bypass.
  const identity = await googleBearerAuthProvider.resolveIdentityFromBearerToken(match[1], { ...config, googleClientId: clientId });
  if (!identity) throw new HttpError(401, "Invalid Google credential.");
  return identity.userId;
}

async function readBody(request: HttpRequest): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (raw.length > 16384) throw new HttpError(413, "Request too large.");
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "Invalid JSON."); }
  if (!object(body)) throw new HttpError(400, "Expected an object.");
  return body;
}

function handler(action: Action) {
  return (request: HttpRequest, context: InvocationContext) => executeHttpHandler(request, context, {
    errorLogMessage: "Track Forge progression request failed.",
    fallbackErrorMessage: "Track Forge progression unavailable.",
    mapError: error => {
      if (error instanceof HttpError) return error;
      context.error("Track Forge progression failed", error);
      return new HttpError(500, "Track Forge progression unavailable.");
    },
    operation: async ({ config }) => {
      const userId = await gameUser(request, config);
      const now = Date.now();
      let progress;
      if (action === "inventory") {
        progress = await readProgress(config, userId);
      } else {
        const body = await readBody(request);
        if (action === "initialize") {
          progress = await initializeProgress(config, userId, now, body.legacy);
        } else {
          progress = await changeProgress(config, userId, current => action === "claim"
            ? claimReward(current, now, body)
            : equipPaint(refreshProgress(current, now), body));
        }
      }
      return jsonResponse(request, config, 200, {
        userId, progress: progress ? publicProgress(refreshProgress(progress, now)) : null
      }, { "Cache-Control": "no-store" });
    }
  });
}

for (const action of ["inventory", "initialize", "claim", "paint"] as const) {
  app.http("trackForge" + action, {
    methods: [action === "inventory" ? "GET" : "POST", "OPTIONS"],
    authLevel: "anonymous",
    route: "trackforge/" + action,
    handler: handler(action)
  });
}
