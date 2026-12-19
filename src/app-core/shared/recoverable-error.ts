/** A JavaScript throw may carry any value; consumers must narrow it before use. */
export type CaughtError = unknown;

/** Report a degraded operation without logging customer data or raw provider payloads. */
export function reportRecoverableError(operation: string, error: CaughtError): void {
  console.warn("[whatfees] recoverable operation failed", {
    operation, errorType: error instanceof Error ? error.constructor.name : typeof error
  });
}
