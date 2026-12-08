/** Report a degraded operation without logging customer data or raw provider payloads. */
export function reportRecoverableError(operation: string, error: unknown): void {
  console.warn("[whatfees] recoverable operation failed", {
    operation, errorType: error instanceof Error ? error.constructor.name : typeof error
  });
}
