import { initGoogleAutoLoginWithRetry, requestGoogleIdentityPrompt } from "../../../utils/googleAutoLogin.ts";
import { resolvePlayBillingPort } from "../../../platform/play-billing/resolvePlayBilling.ts";
import { cacheAuthProfile } from "../../../auth/index.ts";
export {
  applyTargetProfitAccessDefaults
} from "./entitlement-access-defaults.ts";
export type { TargetProfitAccessContext } from "../../../context/entitlements.ts";

interface GoogleProfileClaims {
  name?: string;
  email?: string;
  picture?: string;
}

function decodeGoogleIdTokenClaims(idToken: string): GoogleProfileClaims | null {
  const parts = idToken.split(".");
  if (parts.length < 2) return null;

  const payloadPart = parts[1]?.replace(/-/g, "+").replace(/_/g, "/");
  if (!payloadPart) return null;

  const padded = payloadPart.padEnd(Math.ceil(payloadPart.length / 4) * 4, "=");
  try {
    const decoded = atob(padded);
    const parsed = JSON.parse(decoded) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as GoogleProfileClaims;
    }
    return null;
  } catch {
    return null;
  }
}

export function cacheGoogleProfileFromToken(idToken: string, cacheKey: string): void {
  const claims = decodeGoogleIdTokenClaims(idToken);
  if (!claims) return;

  const name = typeof claims.name === "string" ? claims.name.trim() : "";
  const email = typeof claims.email === "string" ? claims.email.trim() : "";
  const picture = typeof claims.picture === "string" ? claims.picture.trim() : "";

  cacheAuthProfile({ name, email, picture }, cacheKey);
}

export function formatPlayPurchaseError(error: unknown): string {
  if (error instanceof Error) {
    const message = `${error.name}${error.message ? `: ${error.message}` : ""}`.trim();
    return message || "Unknown purchase error.";
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    const parts: string[] = [];
    if (typeof code === "string" && code.trim()) parts.push(`code=${code.trim()}`);
    if (typeof message === "string" && message.trim()) parts.push(message.trim());
    if (parts.length > 0) return parts.join(" | ");
  }
  return "Unknown purchase error.";
}

function purchaseErrorRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function alreadyOwnedCode(value: unknown, allowNumeric: boolean): boolean {
  if (allowNumeric && value === 7) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toUpperCase();
  return normalized === "ITEM_ALREADY_OWNED" || normalized === "ALREADY_OWNED" || (allowNumeric && normalized === "7");
}

export function isAlreadyOwnedPurchaseError(error: unknown): boolean {
  const candidate = purchaseErrorRecord(error);
  const nested = [candidate, purchaseErrorRecord(candidate.details), purchaseErrorRecord(candidate.result)];
  // The provider places response codes and reasons at multiple envelope levels.
  if (alreadyOwnedCode(candidate.code, true)) return true;
  if (nested.some(record => alreadyOwnedCode(record.responseCode, true) || alreadyOwnedCode(record.reason, false))) return true;

  const detail = formatPlayPurchaseError(error).toLowerCase();
  return ["already own", "item already", "owned item"].some(fragment => detail.includes(fragment));
}

export async function hasPlayPurchaseSupport(): Promise<boolean> {
  const billing = await resolvePlayBillingPort();
  return billing ? billing.isAvailable() : false;
}

export { initGoogleAutoLoginWithRetry, requestGoogleIdentityPrompt };

